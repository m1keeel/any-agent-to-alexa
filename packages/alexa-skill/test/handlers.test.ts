import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type {
  AskBridgeInput,
  AskBridgeResult,
  BridgeGateway,
  JobCancelResult,
  JobStatusResult,
  SwitchContextInput,
  SwitchContextResult,
} from "@any-agent-alexa/core";
import { createBridgeSkill, type AlexaSkill } from "../src/index.js";

type Envelopes = Record<string, Record<string, unknown>>;

function loadFixtures(locale: string): Envelopes {
  const url = new URL(`../../../tests/fixtures/alexa/${locale}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Envelopes;
}

interface GatewaySpies {
  gateway: BridgeGateway;
  ask: ReturnType<typeof vi.fn>;
  switchContext: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  getResult: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
}

function createGateway(locale: string): GatewaySpies {
  const spanish = locale.startsWith("es");
  const ask = vi.fn(
    async (input: AskBridgeInput): Promise<AskBridgeResult> => ({
      outcome: "completed",
      jobId: "job-1",
      agentId: input.agentHint ?? "claude",
      speechText: spanish ? "Respuesta del agente." : "Agent answer.",
    })
  );
  const switchContext = vi.fn(
    async (_input: SwitchContextInput): Promise<SwitchContextResult> => ({
      ok: true,
      agentId: "opencode",
      speechText: spanish ? "Cambiado a OpenCode." : "Switched to OpenCode.",
    })
  );
  const getStatus = vi.fn(
    async (): Promise<JobStatusResult> => ({
      found: true,
      jobId: "job-1",
      status: "running",
      speechText: spanish ? "Sigue trabajando." : "Still working.",
    })
  );
  const getResult = vi.fn(
    async (): Promise<JobStatusResult> => ({
      found: true,
      jobId: "job-1",
      status: "completed",
      speechText: spanish ? "El resultado." : "The result.",
    })
  );
  const cancel = vi.fn(
    async (): Promise<JobCancelResult> => ({
      cancelled: true,
      jobId: "job-1",
      speechText: spanish ? "Cancelado." : "Cancelled.",
    })
  );

  return {
    gateway: { ask, switchContext, getStatus, getResult, cancel },
    ask,
    switchContext,
    getStatus,
    getResult,
    cancel,
  };
}

function speechOf(response: Record<string, unknown>): string {
  const body = response["response"] as Record<string, unknown> | undefined;
  const outputSpeech = body?.["outputSpeech"] as Record<string, unknown> | undefined;
  const ssml = typeof outputSpeech?.["ssml"] === "string" ? outputSpeech["ssml"] : "";
  return ssml.replace(/<[^>]+>/g, "");
}

function endSession(response: Record<string, unknown>): boolean | undefined {
  const body = response["response"] as Record<string, unknown> | undefined;
  return body?.["shouldEndSession"] as boolean | undefined;
}

const EXPECTED_END: Record<string, boolean> = {
  launch: false,
  askAgent: false,
  switchContext: false,
  status: false,
  result: false,
  cancel: false,
  confirmPin: false,
  help: false,
  stop: true,
  amazonCancel: true,
  fallback: false,
};

const GATEWAY_KEYS = new Set(["askAgent", "switchContext", "status", "result", "cancel"]);

describe.each(["es-ES", "es-MX", "en-US"])("Alexa skill handlers (%s)", (locale) => {
  const fixtures = loadFixtures(locale);

  for (const key of Object.keys(fixtures)) {
    it(`handles ${key}`, async () => {
      const spies = createGateway(locale);
      const skill: AlexaSkill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
      const response = await skill.invoke(fixtures[key]!);
      const speech = speechOf(response);

      if (key === "sessionEnded") {
        expect(speech).toBe("");
        expect(endSession(response)).toBe(true);
        return;
      }

      expect(speech.length).toBeGreaterThan(0);
      expect(endSession(response)).toBe(EXPECTED_END[key]);

      if (!GATEWAY_KEYS.has(key)) {
        expect(spies.ask).not.toHaveBeenCalled();
        expect(spies.switchContext).not.toHaveBeenCalled();
        expect(spies.getStatus).not.toHaveBeenCalled();
        expect(spies.getResult).not.toHaveBeenCalled();
        expect(spies.cancel).not.toHaveBeenCalled();
      }
    });
  }

  it("routes AskAgentIntent slots to the gateway", async () => {
    const spies = createGateway(locale);
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
    const envelope = fixtures["askAgent"]!;
    const request = envelope["request"] as {
      intent: { slots: Record<string, { value: string }> };
    };
    await skill.invoke(envelope);
    expect(spies.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        query: request.intent.slots["query"]!.value,
        agentHint: request.intent.slots["agent"]!.value,
        locale,
      })
    );
  });

  it("routes SwitchContextIntent slots to the gateway", async () => {
    const spies = createGateway(locale);
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
    const envelope = fixtures["switchContext"]!;
    const request = envelope["request"] as {
      intent: { slots: Record<string, { value: string }> };
    };
    await skill.invoke(envelope);
    expect(spies.switchContext).toHaveBeenCalledWith(
      expect.objectContaining({
        agentHint: request.intent.slots["agent"]!.value,
        workspaceHint: request.intent.slots["project"]!.value,
        locale,
      })
    );
  });

  it("reprompts when an AskAgentIntent has no query", async () => {
    const spies = createGateway(locale);
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
    const envelope = structuredClone(fixtures["askAgent"]!);
    const request = envelope["request"] as { intent: { slots?: Record<string, unknown> } };
    if (request.intent.slots !== undefined) {
      delete request.intent.slots["query"];
    }
    const response = await skill.invoke(envelope);
    const body = response["response"] as Record<string, unknown>;
    expect(spies.ask).not.toHaveBeenCalled();
    expect(body["reprompt"]).toBeDefined();
    expect(endSession(response)).toBe(false);
  });

  it("reprompts when a SwitchContextIntent has no slots", async () => {
    const spies = createGateway(locale);
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
    const envelope = structuredClone(fixtures["switchContext"]!);
    const request = envelope["request"] as { intent: { slots?: Record<string, unknown> } };
    delete request.intent.slots;
    const response = await skill.invoke(envelope);
    const body = response["response"] as Record<string, unknown>;
    expect(spies.switchContext).not.toHaveBeenCalled();
    expect(body["reprompt"]).toBeDefined();
    expect(endSession(response)).toBe(false);
  });

  it("returns a safe error response when the gateway throws", async () => {
    const spies = createGateway(locale);
    spies.ask.mockRejectedValueOnce(new Error("boom"));
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale });
    const response = await skill.invoke(fixtures["askAgent"]!);
    expect(speechOf(response).length).toBeGreaterThan(0);
    expect(endSession(response)).toBe(true);
  });
});
