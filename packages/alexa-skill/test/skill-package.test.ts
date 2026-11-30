import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface InteractionModel {
  interactionModel: {
    languageModel: {
      invocationName: string;
      intents: Array<{
        name: string;
        slots?: Array<{ name: string; type: string; samples?: string[] }>;
        samples?: string[];
      }>;
      types: Array<{ name: string; values: Array<{ name: { value: string } }> }>;
    };
  };
}

function readJson<T>(relative: string): T {
  return JSON.parse(
    readFileSync(new URL(`../skill-package/${relative}`, import.meta.url), "utf8")
  ) as T;
}

describe("skill-package manifest", () => {
  it("declares the three locales and the tunnel endpoint", () => {
    const manifest = readJson<Record<string, unknown>>("skill.json");
    expect(manifest["manifestVersion"]).toBe("1.0");
    const publishing = manifest["publishingInformation"] as {
      locales: Record<string, unknown>;
    };
    expect(Object.keys(publishing.locales).sort()).toEqual(["en-US", "es-ES", "es-MX"]);

    const apis = manifest["apis"] as {
      custom: { endpoint: { uri: string; sslCertificateType: string } };
    };
    expect(apis.custom.endpoint.uri).toBe("https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa");
    expect(apis.custom.endpoint.sslCertificateType).toBe("Wildcard");
  });
});

describe.each(["es-ES", "es-MX", "en-US"])("interaction model %s", (locale) => {
  const model = readJson<InteractionModel>(`interactionModels/custom/${locale}.json`).interactionModel
    .languageModel;

  it("uses the expected invocation name and seed slot types", () => {
    expect(model.invocationName).toBe(locale === "en-US" ? "my agent" : "mi agente");
    const types = new Map(model.types.map((type) => [type.name, type]));
    expect(types.get("AGENT_NAME")?.values.map((value) => value.name.value)).toEqual([
      "claude",
      "opencode",
      "acp",
      "hermes",
      "codex",
      "openclaw",
      "http",
      locale === "en-US" ? "agent" : "agente",
    ]);
    expect(types.get("PROJECT_NAME")?.values.map((value) => value.name.value)).toContain("backend");
  });

  it("declares every custom and built-in intent", () => {
    const names = new Set(model.intents.map((intent) => intent.name));
    for (const name of [
      "AskAgentIntent",
      "SwitchContextIntent",
      "NewConversationIntent",
      "StatusIntent",
      "ResultIntent",
      "CancelIntent",
      "ConfirmPinIntent",
      "AMAZON.HelpIntent",
      "AMAZON.StopIntent",
      "AMAZON.CancelIntent",
      "AMAZON.FallbackIntent",
    ]) {
      expect(names.has(name), `missing ${name}`).toBe(true);
    }
  });

  it("has no slot-level samples anywhere (no dialog model)", () => {
    for (const intent of model.intents) {
      for (const slot of intent.slots ?? []) {
        expect(
          slot.samples,
          `${intent.name}.${slot.name} must not declare samples`
        ).toBeUndefined();
      }
    }
  });

  it("declares a single AMAZON.SearchQuery slot for AskAgentIntent", () => {
    const ask = model.intents.find((intent) => intent.name === "AskAgentIntent");
    expect(ask?.slots).toEqual([{ name: "query", type: "AMAZON.SearchQuery" }]);
    expect(ask?.samples?.length).toBeGreaterThan(0);
  });

  it("never combines AMAZON.SearchQuery with another slot in a sample", () => {
    for (const intent of model.intents) {
      const phraseSlots = (intent.slots ?? []).filter(
        (slot) => slot.type === "AMAZON.SearchQuery"
      );
      if (phraseSlots.length === 0) {
        continue;
      }
      expect(phraseSlots, `${intent.name} must have exactly one SearchQuery slot`).toHaveLength(1);
      expect(intent.slots, `${intent.name} must not mix SearchQuery with other slots`).toHaveLength(
        1
      );

      for (const sample of intent.samples ?? []) {
        const slotNames = [...sample.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
        expect(
          slotNames,
          `sample "${sample}" in "${intent.name}" mixes SearchQuery with another slot`
        ).toEqual(["query"]);
      }
    }
  });

  it("wraps every AMAZON.SearchQuery sample in a carrier phrase", () => {
    const ask = model.intents.find((intent) => intent.name === "AskAgentIntent");
    expect(ask?.samples?.length).toBeGreaterThan(0);
    for (const sample of ask?.samples ?? []) {
      expect(sample).toContain("{query}");
      const firstToken = sample.split(/\s+/)[0];
      expect(firstToken).not.toBe("{query}");
      const carrier = sample
        .replaceAll("{query}", " ")
        .replaceAll("{agent}", " ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .trim();
      expect(carrier.length, `sample "${sample}" has no carrier phrase`).toBeGreaterThan(0);
    }
  });

  it("includes carrier phrases for SwitchContextIntent samples", () => {
    const switchIntent = model.intents.find((intent) => intent.name === "SwitchContextIntent");
    expect(switchIntent?.samples?.length).toBeGreaterThan(0);
    for (const sample of switchIntent?.samples ?? []) {
      expect(sample).toMatch(/\{agent\}|\{project\}/);
    }
  });

  it("declares natural samples for NewConversationIntent", () => {
    const intent = model.intents.find((entry) => entry.name === "NewConversationIntent");
    expect(intent?.slots).toBeUndefined();
    expect(intent?.samples).toHaveLength(4);
  });
});
