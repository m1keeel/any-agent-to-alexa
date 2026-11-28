import { describe, expect, it } from "vitest";
import { VoiceFormatter } from "../src/index.js";

describe("VoiceFormatter.buildPrompt", () => {
  it("adds Spanish and English voice instructions", () => {
    const formatter = new VoiceFormatter();
    const spanish = formatter.buildPrompt("¿Cuántas PRs hay?", "es-ES");
    expect(spanish).toContain("voz alta");
    expect(spanish).toContain("¿Cuántas PRs hay?");

    const english = formatter.buildPrompt("How many PRs?", "en-US");
    expect(english).toContain("read aloud");
    expect(english).toContain("How many PRs?");
  });
});

describe("VoiceFormatter.formatForSpeech", () => {
  it("strips markdown, code, links, URLs and long paths", () => {
    const formatter = new VoiceFormatter();
    const raw = [
      "# Result",
      "",
      "**Bold** and *italic* with [the docs](https://example.com/docs) and `code`.",
      "",
      "- first item",
      "- second item",
      "",
      "More at https://example.com/very/long/path",
      "",
      "File: /Users/mikel/dev/repo/src/app.ts",
    ].join("\n");
    const spoken = formatter.formatForSpeech(raw, undefined, "en-US");
    expect(spoken).not.toContain("#");
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("`");
    expect(spoken).not.toContain("http");
    expect(spoken).not.toContain("/Users");
    expect(spoken).toContain("app.ts");
    expect(spoken).toContain("a link");
    expect(spoken).toContain("the docs");
  });

  it("replaces a message that was entirely a code block", () => {
    const formatter = new VoiceFormatter();
    expect(formatter.formatForSpeech("```ts\nconst x = 1;\n```", undefined, "es-ES")).toBe(
      "He generado un bloque de código. Consúltalo en el historial de tareas."
    );
    expect(formatter.formatForSpeech("```ts\nconst x = 1;\n```", undefined, "en-US")).toContain(
      "code block"
    );
  });

  it("removes fenced code but keeps surrounding prose", () => {
    const formatter = new VoiceFormatter();
    const spoken = formatter.formatForSpeech(
      "Done.\n```js\nconsole.log('x')\n```\nThe tests pass.",
      undefined,
      "en-US"
    );
    expect(spoken).not.toContain("console.log");
    expect(spoken).toContain("Done");
    expect(spoken).toContain("tests pass");
  });

  it("prefers a pre-formatted summary", () => {
    const formatter = new VoiceFormatter();
    const spoken = formatter.formatForSpeech("raw long text", "Short summary.", "en-US");
    expect(spoken).toBe("Short summary.");
  });

  it("clamps to maxSentences", () => {
    const formatter = new VoiceFormatter({ maxSentences: 2 });
    const spoken = formatter.formatForSpeech("One. Two. Three. Four.", undefined, "en-US");
    expect(spoken).toBe("One. Two.");
  });

  it("clamps to maxSpokenChars without cutting mid-word", () => {
    const formatter = new VoiceFormatter({ maxSpokenChars: 100, maxSentences: 10 });
    const raw =
      "This is a deliberately verbose answer with many words that should be shortened " +
      "because the speaker only has a small window to say something useful.";
    const spoken = formatter.formatForSpeech(raw, undefined, "en-US");
    expect(spoken.length).toBeLessThanOrEqual(100);
    expect(spoken.endsWith("...")).toBe(true);
    expect(spoken).not.toMatch(/\s\.\.\.$/);
  });

  it("returns a localized empty-response message", () => {
    const formatter = new VoiceFormatter();
    expect(formatter.formatForSpeech("   ", undefined, "es-ES")).toContain("ninguna respuesta");
    expect(formatter.formatForSpeech("", undefined, "en-US")).toContain("did not return");
  });
});
