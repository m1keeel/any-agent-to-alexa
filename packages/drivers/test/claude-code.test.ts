import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DriverError,
  type AgentDriver,
  type NormalizedEvent,
  type RunInput,
} from "@any-agent-alexa/core";
import { ClaudeCodeDriver } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/claude-mock.mjs", import.meta.url));

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: "run-1",
    prompt: "check the tests",
    securityMode: "read-only",
    ...overrides,
  };
}

async function collect(
  driver: AgentDriver,
  config: Record<string, unknown>,
  runInput: RunInput
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = [];
  const handle = await driver.startRun(runInput, config, (event) => events.push(event));
  return { events, cancel: () => handle.cancel() };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for event");
}

describe("ClaudeCodeDriver", () => {
  it("parses NDJSON session, progress and completed events", async () => {
    const driver = new ClaudeCodeDriver();
    const { events } = await collect(driver, { command: fixture }, input());
    await waitFor(() => events.some((event) => event.type === "completed" || event.type === "error"));

    const bound = events.find((event) => event.type === "session_bound");
    expect(bound).toEqual({ type: "session_bound", externalSessionId: "mock-session" });
    const progress = events.find((event) => event.type === "progress");
    expect(progress).toMatchObject({ type: "progress", toolName: "Bash" });
    const completed = events.find((event) => event.type === "completed");
    expect(completed).toEqual({ type: "completed", rawText: "All good." });
  });

  it("reports Claude result errors", async () => {
    const driver = new ClaudeCodeDriver();
    const { events } = await collect(
      driver,
      { command: fixture, env: { MOCK_CLAUDE_MODE: "error" } },
      input()
    );
    await waitFor(() => events.some((event) => event.type === "error"));
    expect(events.find((event) => event.type === "error")).toMatchObject({
      code: "CLAUDE_RUN_ERROR",
      recoverable: false,
    });
  });

  it("reports non-zero exits with stderr tail", async () => {
    const driver = new ClaudeCodeDriver();
    const { events } = await collect(
      driver,
      { command: fixture, env: { MOCK_CLAUDE_MODE: "exit" } },
      input()
    );
    await waitFor(() => events.some((event) => event.type === "error"));
    const error = events.find((event) => event.type === "error");
    expect(error).toMatchObject({ code: "CLAUDE_EXIT_3" });
    expect((error as { message: string }).message).toContain("mock failure");
  });

  it("cancels a hanging process idempotently", async () => {
    const driver = new ClaudeCodeDriver();
    const { events, cancel } = await collect(
      driver,
      { command: fixture, env: { MOCK_CLAUDE_MODE: "hang" } },
      input()
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await cancel();
    await cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toHaveLength(0);
  });

  it("rejects a missing workspace directory before spawning", async () => {
    const driver = new ClaudeCodeDriver();
    await expect(
      driver.startRun(input({ cwd: "/definitely/not/a/workspace" }), { command: fixture }, () => {})
    ).rejects.toMatchObject({ code: "INVALID_WORKSPACE_PATH" });
  });

  it("reports spawn errors for a missing binary", async () => {
    const driver = new ClaudeCodeDriver();
    const { events } = await collect(driver, { command: "/missing/claude-binary" }, input());
    await waitFor(() => events.some((event) => event.type === "error"));
    expect(events.find((event) => event.type === "error")).toMatchObject({
      code: "CLAUDE_SPAWN_ERROR",
    });
  });

  it("healthchecks by running --version", async () => {
    const driver = new ClaudeCodeDriver();
    expect(await driver.healthcheck({ command: fixture })).toEqual({
      ok: true,
      detail: "claude --version exited 0",
    });
    const missing = await driver.healthcheck({ command: "/missing/claude-binary" });
    expect(missing.ok).toBe(false);
  });

  it("validates its driver config", async () => {
    const driver = new ClaudeCodeDriver();
    const bad = await driver.healthcheck({ command: "" });
    expect(bad.ok).toBe(false);
    await expect(
      driver.startRun(input(), { command: fixture, extraArgs: "not-an-array" }, () => {})
    ).rejects.toBeInstanceOf(Error);
  });

  it("uses the driver error class for spawn failures", async () => {
    const driver = new ClaudeCodeDriver();
    try {
      await driver.startRun(
        input({ cwd: "/definitely/not/a/workspace" }),
        { command: fixture },
        () => {}
      );
      expect.unreachable("expected invalid workspace");
    } catch (error) {
      expect(error).toBeInstanceOf(DriverError);
    }
  });
});
