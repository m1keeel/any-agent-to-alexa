/**
 * Speech-to-text friendly normalization + Damerau-Levenshtein matching.
 * Voice transcripts routinely mangle agent names ("open code", "clau de",
 * "hermes" -> "ermes") so matching is intentionally forgiving, but an
 * explicit user-provided name is never silently replaced by another agent.
 */

export interface MatchableEntity {
  id: string
  displayName: string
  aliases: string[]
}

export type EntityMatchResult =
  | { ok: true; id: string }
  | { ok: false; errorCode: 'AMBIGUOUS_MATCH' | 'NOT_FOUND' }

export interface PreparedEntityCandidate {
  readonly normalized: string
  readonly compact: string
}

export interface PreparedMatchableEntity {
  readonly id: string
  readonly candidates: readonly PreparedEntityCandidate[]
}

export function normalizeSpokenTerm(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function compact(input: string): string {
  return input.replace(/\s+/g, '')
}

/** Damerau-Levenshtein distance (optimal string alignment variant). */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  if (a.length === 0) {
    return b.length
  }
  if (b.length === 0) {
    return a.length
  }

  const cols = b.length + 1
  let prevPrev = new Int32Array(cols)
  let prev = new Int32Array(cols)
  let curr = new Int32Array(cols)
  for (let j = 0; j < cols; j += 1) {
    prev[j] = j
  }

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    const aCurrent = a.charCodeAt(i - 1)
    const aPrevious = i > 1 ? a.charCodeAt(i - 2) : -1
    for (let j = 1; j < cols; j += 1) {
      const bCurrent = b.charCodeAt(j - 1)
      const cost = aCurrent === bCurrent ? 0 : 1
      let value = prev[j]! + 1
      const insertion = curr[j - 1]! + 1
      if (insertion < value) {
        value = insertion
      }
      const substitution = prev[j - 1]! + cost
      if (substitution < value) {
        value = substitution
      }
      if (
        i > 1 &&
        j > 1 &&
        aCurrent === b.charCodeAt(j - 2) &&
        aPrevious === bCurrent
      ) {
        const transposition = prevPrev[j - 2]! + 1
        if (transposition < value) {
          value = transposition
        }
      }
      curr[j] = value
    }
    const rotated = prevPrev
    prevPrev = prev
    prev = curr
    curr = rotated
  }
  return prev[b.length]!
}

export function damerauLevenshteinBounded(
  a: string,
  b: string,
  maxDistance: number,
): number | null {
  if (maxDistance < 0) {
    return null
  }
  if (a === b) {
    return 0
  }
  if (Math.abs(a.length - b.length) > maxDistance) {
    return null
  }
  if (a.length === 0) {
    return b.length
  }
  if (b.length === 0) {
    return a.length
  }

  const cols = b.length + 1
  let prevPrev = new Int32Array(cols)
  let prev = new Int32Array(cols)
  let curr = new Int32Array(cols)
  for (let j = 0; j < cols; j += 1) {
    prev[j] = j
  }

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    let rowMin = i
    const aCurrent = a.charCodeAt(i - 1)
    const aPrevious = i > 1 ? a.charCodeAt(i - 2) : -1
    for (let j = 1; j < cols; j += 1) {
      const bCurrent = b.charCodeAt(j - 1)
      const cost = aCurrent === bCurrent ? 0 : 1
      let value = prev[j]! + 1
      const insertion = curr[j - 1]! + 1
      if (insertion < value) {
        value = insertion
      }
      const substitution = prev[j - 1]! + cost
      if (substitution < value) {
        value = substitution
      }
      if (
        i > 1 &&
        j > 1 &&
        aCurrent === b.charCodeAt(j - 2) &&
        aPrevious === bCurrent
      ) {
        const transposition = prevPrev[j - 2]! + 1
        if (transposition < value) {
          value = transposition
        }
      }
      curr[j] = value
      if (value < rowMin) {
        rowMin = value
      }
    }
    if (rowMin > maxDistance) {
      return null
    }
    const rotated = prevPrev
    prevPrev = prev
    prev = curr
    curr = rotated
  }
  const distance = prev[b.length]!
  return distance <= maxDistance ? distance : null
}

export function prepareMatchableEntities(
  entities: readonly MatchableEntity[],
): PreparedMatchableEntity[] {
  return entities.map((entity) => {
    const seen = new Set<string>()
    const candidates: PreparedEntityCandidate[] = []
    for (const raw of [entity.id, entity.displayName, ...entity.aliases]) {
      const normalized = normalizeSpokenTerm(raw)
      if (normalized === '' || seen.has(normalized)) {
        continue
      }
      seen.add(normalized)
      candidates.push({ normalized, compact: compact(normalized) })
    }
    return { id: entity.id, candidates }
  })
}

function toResult(ids: readonly string[]): EntityMatchResult | null {
  if (ids.length === 0) {
    return null
  }
  if (ids.length > 1) {
    return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
  }
  return { ok: true, id: ids[0]! }
}

export function isExactOrCompactPreparedEntityMatch(
  prepared: readonly PreparedMatchableEntity[],
  hint: string,
): boolean {
  const normalizedHint = normalizeSpokenTerm(hint)
  if (normalizedHint === '') {
    return false
  }
  const compactHint = compact(normalizedHint)
  for (const entity of prepared) {
    for (const candidate of entity.candidates) {
      if (
        candidate.normalized === normalizedHint ||
        candidate.compact === compactHint
      ) {
        return true
      }
    }
  }
  return false
}

function matchNormalizedHint(
  prepared: readonly PreparedMatchableEntity[],
  normalizedHint: string,
): EntityMatchResult {
  const exactIds = new Set<string>()
  for (const entity of prepared) {
    if (
      entity.candidates.some(
        (candidate) => candidate.normalized === normalizedHint,
      )
    ) {
      exactIds.add(entity.id)
    }
  }
  if (exactIds.size > 0) {
    return toResult([...exactIds])!
  }

  // Compact match ("open code" -> "opencode").
  const compactHint = compact(normalizedHint)
  const compactIds = new Set<string>()
  for (const entity of prepared) {
    if (
      entity.candidates.some((candidate) => candidate.compact === compactHint)
    ) {
      compactIds.add(entity.id)
    }
  }
  if (compactIds.size > 0) {
    return toResult([...compactIds])!
  }

  let bestDistance = Number.POSITIVE_INFINITY
  let bestIds: string[] = []

  for (const entity of prepared) {
    for (const candidate of entity.candidates) {
      const normalizedCandidate = candidate.normalized
      const maxLen = Math.max(normalizedHint.length, normalizedCandidate.length)
      // Accepted iff (maxLen >= 5 && d <= 2) || (1 - d / maxLen >= 0.72 && d > 0)
      const similarityMaxDist = Math.floor(maxLen * 0.28 + 1e-9)
      const maxAllowedDist = Math.max(maxLen >= 5 ? 2 : 0, similarityMaxDist)
      const bound = Math.min(maxAllowedDist, bestDistance)
      if (
        bound === 0 ||
        Math.abs(normalizedHint.length - normalizedCandidate.length) > bound
      ) {
        continue
      }
      const distance = damerauLevenshteinBounded(
        normalizedHint,
        normalizedCandidate,
        bound,
      )
      if (distance === null) {
        continue
      }
      // Keep the exact floating-point check so 0.72 boundary behavior is stable.
      const similarity = maxLen === 0 ? 1 : 1 - distance / maxLen
      const accepted =
        (maxLen >= 5 && distance <= 2) || (similarity >= 0.72 && distance > 0)
      if (!accepted) {
        continue
      }
      if (distance < bestDistance) {
        bestDistance = distance
        bestIds = [entity.id]
      } else if (distance === bestDistance && !bestIds.includes(entity.id)) {
        bestIds.push(entity.id)
      }
    }
  }

  if (bestIds.length === 0) {
    return { ok: false, errorCode: 'NOT_FOUND' }
  }
  if (bestIds.length > 1) {
    return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
  }
  return { ok: true, id: bestIds[0]! }
}

export function matchPreparedSpokenEntity(
  prepared: readonly PreparedMatchableEntity[],
  hint: string,
): EntityMatchResult {
  const normalizedHint = normalizeSpokenTerm(hint)
  if (normalizedHint === '') {
    return { ok: false, errorCode: 'NOT_FOUND' }
  }
  return matchNormalizedHint(prepared, normalizedHint)
}

export function matchSpokenEntity(
  entities: MatchableEntity[],
  hint: string,
): EntityMatchResult {
  const normalizedHint = normalizeSpokenTerm(hint)
  if (normalizedHint === '') {
    return { ok: false, errorCode: 'NOT_FOUND' }
  }
  return matchNormalizedHint(prepareMatchableEntities(entities), normalizedHint)
}
