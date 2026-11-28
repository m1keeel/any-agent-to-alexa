import { isSpanishLocale, message } from "./messages.js";

export interface VoiceFormatterOptions {
  /** Maximum number of spoken characters (100..2000). Default 600. */
  maxSpokenChars?: number;
  /** Maximum number of sentences. Default 3. */
  maxSentences?: number;
}

/**
 * Deterministic (Level 0) voice formatter. No LLM calls: it strips markdown,
 * code, long URLs and raw file paths, then clamps the answer to a short spoken
 * summary while the full text remains in the job history.
 */
export class VoiceFormatter {
  private readonly maxSpokenChars: number;
  private readonly maxSentences: number;

  constructor(options: VoiceFormatterOptions = {}) {
    this.maxSpokenChars = options.maxSpokenChars ?? 600;
    this.maxSentences = options.maxSentences ?? 3;
  }

  buildPrompt(userPrompt: string, locale: string): string {
    const instruction = isSpanishLocale(locale)
      ? "Responde para ser leído en voz alta por un altavoz: usa una a tres frases cortas en prosa natural, sin markdown, sin bloques de código, sin URLs completas y sin rutas de archivo largas. Da primero la conclusión. Si el usuario pide detalle técnico, resúmelo brevemente en palabras."
      : "Answer as text that will be read aloud by a speaker: use one to three short sentences of natural prose, with no markdown, no code blocks, no full URLs and no long file paths. Lead with the conclusion. If the user asks for technical detail, summarize it briefly in words.";
    return `${instruction}\n\n${userPrompt}`;
  }

  formatForSpeech(
    rawText: string,
    preFormattedSummary?: string,
    locale = "es-ES"
  ): string {
    const spanish = isSpanishLocale(locale);
    const source = preFormattedSummary?.trim() || rawText;

    let text = source;
    const hadCodeBlock = /```[\s\S]*?```/.test(text);
    text = text.replace(/```[\s\S]*?```/g, " ");
    if (hadCodeBlock && text.trim() === "") {
      return spanish
        ? "He generado un bloque de código. Consúltalo en el historial de tareas."
        : "I generated a code block. Check it in the task history.";
    }

    text = text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d+[.)]\s+/gm, "")
      .replace(/^\s*([-*_])\1{2,}\s*$/gm, " ");

    const linkLabel = spanish ? "un enlace" : "a link";
    text = text.replace(/https?:\/\/[^\s<>"'\])]+/g, linkLabel);

    text = text.replace(/[A-Za-z]:\\(?:[^\\\s]+\\){1,}[^\\\s]+/g, (value) =>
      basename(value)
    );
    text = text.replace(/(?:\/[\w.@+-]+){3,}\/?/g, (value) => basename(value));
    text = text.replace(/\b(?:[\w.@+-]+\/){2,}[\w.@+-]+\b/g, (value) =>
      basename(value)
    );

    text = text.replace(/\s+/g, " ").trim();
    if (text === "") {
      return message(locale, "emptyAgentResponse");
    }

    const sentenceMatches = text.split(/(?<=[.!?])\s+/u);
    const sentences = sentenceMatches
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== "")
      .slice(0, this.maxSentences);
    let spoken = sentences.join(" ").trim();
    if (spoken === "") {
      spoken = text;
    }

    if (spoken.length > this.maxSpokenChars) {
      const hardLimit = Math.max(0, this.maxSpokenChars - 3);
      let cut = spoken.slice(0, hardLimit);
      const lastSpace = cut.lastIndexOf(" ");
      if (lastSpace > hardLimit * 0.6) {
        cut = cut.slice(0, lastSpace);
      }
      spoken = `${cut.replace(/[\s,;:.!?-]+$/u, "")}...`;
    }

    return spoken;
  }
}

function basename(value: string): string {
  const cleaned = value.replace(/[.,;:!?]+$/u, "");
  const parts = cleaned.split(/[\\/]+/).filter((part) => part !== "");
  return parts.length > 0 ? (parts[parts.length - 1] ?? cleaned) : cleaned;
}
