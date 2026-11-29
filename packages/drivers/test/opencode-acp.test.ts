import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { NormalizedEvent, RunInput } from "@any-agent-alexa/core";
import { OpenCodeDriver, parseOpenCodeVersion, type VersionDetectionResult } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/opencode-acp-mock.mjs", import.meta.url));

function versioned(version: string): VersionDetectionResult {
  const parsed = parseOpenCodeVersion(version);
  if (parsed === null) {
    throw new Error(`bad test version ${version}`);
  }
  return { ok: true, version, major: parsed.major, parsed };
}

function driverFor(version = "2.0.14"): OpenCodeDriver {
  return new OpenCodeDriver({
    detectVersion: async () => versioned(version),
  });
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: "oc2-run-1",
    prompt: "hello",
    securityMode: "read-only",
    ...overrides,
  };
}

async function collect(
  prompt: string,
  overrides: Partial<RunInput> = {},
  config: Record<string, unknown> = {},
  version = "2.0.14"
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = [];
  const driver = driverFor(version);
  const handle = await driver.startRun(
    input({ prompt, ...overrides }),
    {
      opencodeBinary: fixture,
      acpInitTimeoutMs: 3000,
      ...config,
    },
    (event) => events.push(event)
  );
  return { events, cancel: () => handle.cancel() };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for OpenCode ACP event");
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === "completed" || event.type === "error";

describe("OpenCode 2.x over ACP", () => {
  it("selects ACP automatically, creates a session and completes", async () => {
    const { events } = await collect("hello");
    await waitFor(() => events.some(settled));

    expect(events.find((event) => event.type === "session_bound")).toEqual({
      type: "session_bound",
      externalSessionId: "oc2-session",
    });
    expect(events.find((event) => event.type === "completed")).toEqual({
      type: "completed",
      rawText: "OpenCode 2 answer",
    });
  });

  it("falls back to session/new when session/load is refused for another folder", async () => {
    const { events } = await collect("hello", { externalSessionId: "old-folder-session" });
    await waitFor(() => events.some(settled));

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.find((event) => event.type === "session_bound")).toEqual({
      type: "session_bound",
      externalSessionId: "oc2-session",
    });
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      rawText: "OpenCode 2 answer",
    });
  });

  it("reports ACP retries as progress and ignores unknown notifications", async () => {
    const { events } = await collect("retry please");
    await waitFor(() => events.some(settled));

    expect(
      events.find(
        (event) => event.type === "progress" && event.summary.includes("retrying")
      )
    ).toBeDefined();
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      rawText: "Retried successfully",
    });
  });

  it("maps rate-limit provider errors to a recoverable actionable error", async () => {
    const { events } = await collect("quota please");
    await waitFor(() => events.some(settled));

    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      code: "OPENCODE_PROVIDER_LIMIT",
      recoverable: true,
    });
    const error = events.find((event) => event.type === "error");
    expect((error as { message: string }).message).toContain("plan or provider credits");
  });

  it("maps a rate_limit stop reason to a recoverable provider error", async () => {
    const { events } = await collect("ratelimit please");
    await waitFor(() => events.some(settled));
    expect(events.find((event) => event.type === "error")).toMatchObject({
      code: "OPENCODE_PROVIDER_LIMIT",
      recoverable: true,
    });
  });

  it("maps free-model refusals to an actionable paid-model error", async () => {
    const { events } = await collect("free model please");
    await waitFor(() => events.some(settled));

    const error = events.find((event) => event.type === "error");
    expect(error).toMatchObject({
      code: "OPENCODE_FREE_MODEL_REFUSED",
      recoverable: true,
    });
    expect((error as { message: string }).message).toContain("opencode.json");
    expect((error as { message: string }).message).toContain("paid model");
  });

  it("handles permission requests with the shared ACP path", async () => {
    const { events } = await collect("write a file");
    await waitFor(() => events.some((event) => event.type === "needs_approval"));
    expect(events.find((event) => event.type === "needs_approval")).toEqual({
      type: "needs_approval",
      approvalId: "901",
      summary: "Edit file",
    });
    await waitFor(() => events.some(settled));
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      rawText: "OpenCode decision reject-once",
    });
  });

  it("cancels the ACP child cleanly", async () => {
    const { events, cancel } = await collect("hang");
    await waitFor(() => events.some((event) => event.type === "session_bound"));
    await cancel();
    await cancel();
    expect(events.some(settled)).toBe(false);
  });

  it("forces the mandatory OpenCode ACP environment over user env", async () => {
    const { events } = await collect("hello", {}, {
      env: {
        OPENCODE_CLIENT: "wrong",
        OPENCODE_ENABLE_QUESTION_TOOL: "true",
      },
    });
    await waitFor(() => events.some(settled));
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      rawText: "OpenCode 2 answer",
    });
  });

  it("reuses ACP for an explicit transport=acp on OpenCode 1.x", async () => {
    const { events } = await collect("hello", {}, { transport: "acp" }, "1.18.31");
    await waitFor(() => events.some(settled));
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      rawText: "OpenCode 2 answer",
    });
  });

  it("healthchecks 2.x with an ACP initialize handshake", async () => {
    const result = await driverFor().healthcheck({
      opencodeBinary: fixture,
      acpInitTimeoutMs: 3000,
    });
    expect(result).toMatchObject({ ok: true });
    expect(result.detail).toContain("ACP initialize handshake succeeded");
  });

  it("reports an actionable ACP healthcheck failure for a missing binary", async () => {
    const result = await driverFor().healthcheck({
      opencodeBinary: "/missing/opencode-binary",
      acpInitTimeoutMs: 1000,
    });
    expect(result).toMatchObject({ ok: false });
    expect(result.detail).toContain("Cannot");
    expect(result.detail).toContain("/missing/opencode-binary");
  });

  it("fails closed when 2.x is forced onto HTTP", async () => {
    const driver = driverFor();
    await expect(
      driver.startRun(input(), { opencodeBinary: fixture, transport: "http" }, () => {})
    ).rejects.toMatchObject({ code: "OPENCODE_TRANSPORT_MISMATCH" });
    await expect(
      driver.healthcheck({ opencodeBinary: fixture, transport: "http" })
    ).resolves.toMatchObject({ ok: false });
  });
});
