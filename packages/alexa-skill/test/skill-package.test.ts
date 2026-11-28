import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface InteractionModel {
  interactionModel: {
    languageModel: {
      invocationName: string;
      intents: Array<{
        name: string;
        slots?: Array<{ name: string; type: string }>;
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
      locale === "en-US" ? "agent" : "agente",
    ]);
    expect(types.get("PROJECT_NAME")?.values.map((value) => value.name.value)).toContain("backend");
  });

  it("declares every custom and built-in intent", () => {
    const names = new Set(model.intents.map((intent) => intent.name));
    for (const name of [
      "AskAgentIntent",
      "SwitchContextIntent",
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
    const ask = model.intents.find((intent) => intent.name === "AskAgentIntent");
    expect(ask?.slots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "agent", type: "AGENT_NAME" }),
        expect.objectContaining({ name: "query", type: "AMAZON.SearchQuery" }),
      ])
    );
    const confirm = model.intents.find((intent) => intent.name === "ConfirmPinIntent");
    expect(confirm?.slots).toEqual([
      expect.objectContaining({ name: "pin", type: "AMAZON.FOUR_DIGIT_NUMBER" }),
    ]);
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
});
