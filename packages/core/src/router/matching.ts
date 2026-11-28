/**
 * Speech-to-text friendly normalization + Damerau-Levenshtein matching.
 * Voice transcripts routinely mangle agent names ("open code", "clau de",
 * "hermes" -> "ermes") so matching is intentionally forgiving, but an
 * explicit user-provided name is never silently replaced by another agent.
 */

export interface MatchableEntity {
  id: string;
  displayName: string;
  aliases: string[];
}

export type EntityMatchResult =
  | { ok: true; id: string }
  | { ok: false; errorCode: "AMBIGUOUS_MATCH" | "NOT_FOUND" };

export function normalizeSpokenTerm(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compact(input: string): string {
  return input.replace(/\s+/g, "");
}

/** Damerau-Levenshtein distance (optimal string alignment variant). */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const rows = a.length + 1;
  const cols = b.length + 1;
  const matrix: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));

  for (let i = 0; i < rows; i += 1) {
    matrix[i]![0] = i;
  }
  for (let j = 0; j < cols; j += 1) {
    matrix[0]![j] = j;
  }

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        matrix[i - 1]![j]! + 1,
        matrix[i]![j - 1]! + 1,
        matrix[i - 1]![j - 1]! + cost
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        value = Math.min(value, matrix[i - 2]![j - 2]! + 1);
      }
      matrix[i]![j] = value;
    }
  }
  return matrix[a.length]![b.length]!;
}

function collectMatches(
  entities: MatchableEntity[],
  predicate: (candidate: string) => boolean
): string[] {
  const ids = new Set<string>();
  for (const entity of entities) {
    const candidates = [entity.id, entity.displayName, ...entity.aliases];
    if (candidates.some((candidate) => predicate(candidate))) {
      ids.add(entity.id);
    }
  }
  return [...ids];
}

function toResult(ids: string[]): EntityMatchResult | null {
  if (ids.length === 0) {
    return null;
  }
  if (ids.length > 1) {
    return { ok: false, errorCode: "AMBIGUOUS_MATCH" };
  }
  return { ok: true, id: ids[0]! };
}

export function matchSpokenEntity(
  entities: MatchableEntity[],
  hint: string
): EntityMatchResult {
  const normalizedHint = normalizeSpokenTerm(hint);
  if (normalizedHint === "") {
    return { ok: false, errorCode: "NOT_FOUND" };
  }

  // 1. Exact normalized match against id, display name or aliases.
  const exact = toResult(
    collectMatches(entities, (candidate) => normalizeSpokenTerm(candidate) === normalizedHint)
  );
  if (exact !== null) {
    return exact;
  }

  // 2. Compact match ("open code" -> "opencode").
  const compactHint = compact(normalizedHint);
  const compactMatches = toResult(
    collectMatches(entities, (candidate) => compact(normalizeSpokenTerm(candidate)) === compactHint)
  );
  if (compactMatches !== null) {
    return compactMatches;
  }

  // 3. Fuzzy match.
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestIds: string[] = [];

  for (const entity of entities) {
    const candidates = [entity.id, entity.displayName, ...entity.aliases];
    for (const candidate of candidates) {
      const normalizedCandidate = normalizeSpokenTerm(candidate);
      if (normalizedCandidate === "") {
        continue;
      }
      const distance = damerauLevenshtein(normalizedHint, normalizedCandidate);
      const maxLen = Math.max(normalizedHint.length, normalizedCandidate.length);
      const similarity = maxLen === 0 ? 1 : 1 - distance / maxLen;
      const accepted =
        (maxLen >= 5 && distance <= 2) || (similarity >= 0.72 && distance > 0);
      if (!accepted) {
        continue;
      }
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIds = [entity.id];
      } else if (distance === bestDistance && !bestIds.includes(entity.id)) {
        bestIds.push(entity.id);
      }
    }
  }

  if (bestIds.length === 0) {
    return { ok: false, errorCode: "NOT_FOUND" };
  }
  if (bestIds.length > 1) {
    return { ok: false, errorCode: "AMBIGUOUS_MATCH" };
  }
  return { ok: true, id: bestIds[0]! };
}
