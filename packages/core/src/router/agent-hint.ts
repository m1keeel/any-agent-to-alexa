import type { AgentHintParseResult } from "../contracts/index.js";
import {
  matchSpokenEntity,
  normalizeSpokenTerm,
  type MatchableEntity,
} from "./matching.js";

export type { AgentHintParseResult };

/** Words that may precede the agent name without being part of the prompt. */
const LEADING_NOISE = new Set([
  "a",
  "al",
  "con",
  "para",
  "que",
  "to",
  "for",
  "the",
]);

/** Linking words that may sit between the agent name and the actual request. */
const POST_AGENT_CONNECTORS = new Set(["que", "to", "for"]);

/**
 * Common words that must never be treated as an agent through fuzzy matching.
 * An exact configured alias/displayName still wins, so a user may deliberately
 * name an agent "the" if their config says so.
 */
const COMMON_WORDS = new Set([
  "about",
  "que",
  "the",
  "esto",
  "eso",
  "this",
  "that",
  "what",
  "how",
  "why",
  "when",
  "where",
  "who",
  "is",
  "are",
  "was",
  "were",
  "please",
]);

const MAX_ENTITY_TOKENS = 8;

interface Token {
  raw: string;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(/\S+/gu)].map((match) => {
    const start = match.index ?? 0;
    return {
      raw: match[0],
      start,
      end: start + match[0].length,
    };
  });
}

function normalized(value: string): string {
  return normalizeSpokenTerm(value);
}

function candidateNames(entity: MatchableEntity): string[] {
  return [entity.id, entity.displayName, ...entity.aliases];
}

/** Token counts of every configured name, so spans never swallow extra words. */
function candidateSpanCounts(entities: MatchableEntity[]): number[] {
  const counts = new Set<number>([1]);
  for (const entity of entities) {
    for (const candidate of candidateNames(entity)) {
      const count = normalized(candidate).split(" ").filter(Boolean).length;
      if (count > 0) {
        counts.add(Math.min(count, MAX_ENTITY_TOKENS));
      }
    }
  }
  return [...counts].sort((a, b) => b - a);
}

function exactOrCompactMatch(
  entities: MatchableEntity[],
  text: string
): { id: string } | null {
  const target = normalized(text);
  if (target === "") {
    return null;
  }
  const compactTarget = target.replace(/\s+/g, "");
  const ids = new Set<string>();
  for (const entity of entities) {
    const matches = candidateNames(entity).some((candidate) => {
      const normalizedCandidate = normalized(candidate);
      return (
        normalizedCandidate === target ||
        normalizedCandidate.replace(/\s+/g, "") === compactTarget
      );
    });
    if (matches) {
      ids.add(entity.id);
    }
  }
  // A tie is ambiguous: do not consume words for it and try a shorter span.
  return ids.size === 1 ? { id: [...ids][0]! } : null;
}

function isExactEntityName(entities: MatchableEntity[], text: string): boolean {
  return exactOrCompactMatch(entities, text) !== null;
}

function isLeadingNoise(token: string): boolean {
  return LEADING_NOISE.has(normalized(token));
}

function stripLeadingSeparators(text: string): string {
  return text.replace(/^[\s,;:.!?"'“”‘’«»()[\],\-–—]+/u, "");
}

function stripPostAgentConnectors(text: string): string {
  let rest = stripLeadingSeparators(text);
  for (;;) {
    const match = /^([\p{L}\p{N}]+)/u.exec(rest);
    if (match === null) {
      break;
    }
    const word = match[1]!;
    if (!POST_AGENT_CONNECTORS.has(word.toLowerCase())) {
      break;
    }
    rest = stripLeadingSeparators(rest.slice(word.length));
  }
  return rest.trim();
}

function matchAt(
  tokens: Token[],
  start: number,
  entities: MatchableEntity[],
  spanCounts: number[]
): { id: string; end: number } | null {
  const available = tokens.length - start;
  for (const span of spanCounts) {
    if (span > available) {
      continue;
    }
    const slice = tokens.slice(start, start + span);
    const candidate = slice.map((token) => token.raw).join(" ");

    if (span > 1) {
      // Multi-word names must match exactly (or compactly): fuzzy matching
      // here would happily swallow the first word of the real prompt when a
      // two-word display name happens to be similar ("Claude, qué" ~
      // "Claude Code").
      const exact = exactOrCompactMatch(entities, candidate);
      if (exact !== null) {
        return { id: exact.id, end: slice[span - 1]!.end };
      }
      continue;
    }

    // Fuzzy matches on generic words ("the", "about") are too risky; still
    // allow an exact configured alias such as an agent literally named
    // "about".
    if (
      COMMON_WORDS.has(normalized(candidate)) &&
      !isExactEntityName(entities, candidate)
    ) {
      continue;
    }

    const result = matchSpokenEntity(entities, candidate);
    if (result.ok) {
      return { id: result.id, end: slice[span - 1]!.end };
    }
  }
  return null;
}

/**
 * Extracts a configured agent name from the beginning of a raw voice
 * transcript and returns the cleaned prompt that should reach the driver.
 *
 * The parser is deliberately conservative: it only consumes a leading name
 * that matches an enabled agent (exact, compact or the resolver's fuzzy
 * threshold) and tolerates common connectors/noise before or right after it.
 * When nothing matches, the original transcript is returned untouched.
 * It never throws.
 */
export function extractAgentHint(
  transcript: string,
  entities: MatchableEntity[]
): AgentHintParseResult {
  const original = typeof transcript === "string" ? transcript : "";
  if (original.trim() === "" || entities.length === 0) {
    return { prompt: original };
  }

  const tokens = tokenize(original);
  const spanCounts = candidateSpanCounts(entities);

  let start = 0;
  while (start < tokens.length) {
    const match = matchAt(tokens, start, entities, spanCounts);
    if (match !== null) {
      return {
        agentHint: match.id,
        prompt: stripPostAgentConnectors(original.slice(match.end)),
      };
    }
    if (!isLeadingNoise(tokens[start]!.raw)) {
      break;
    }
    start += 1;
  }

  return { prompt: original };
}
