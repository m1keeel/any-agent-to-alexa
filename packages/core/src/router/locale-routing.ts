import {
  routingCacheRevision,
  resolveVoiceCatalog,
  type VoiceRoutingCatalog,
} from '../voice/catalog.js'
import {
  damerauLevenshtein,
  normalizeSpokenTerm,
  type MatchableEntity,
} from './matching.js'

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function uniqueWords(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const value = raw.trim().toLowerCase()
    if (value !== '' && !seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function mergeRouting(
  ...catalogs: readonly VoiceRoutingCatalog[]
): VoiceRoutingCatalog {
  const merged = (key: keyof VoiceRoutingCatalog): string[] =>
    uniqueWords(catalogs.flatMap((catalog) => catalog[key]))
  return {
    leadingNoise: merged('leadingNoise'),
    postAgentConnectors: merged('postAgentConnectors'),
    commonWords: merged('commonWords'),
    targetFillers: merged('targetFillers'),
    singleTargetFillers: merged('singleTargetFillers'),
    agentKeywords: merged('agentKeywords'),
    workspaceKeywords: merged('workspaceKeywords'),
    compoundSeparators: merged('compoundSeparators'),
    reverseCompoundSeparators: merged('reverseCompoundSeparators'),
    switchVerbs: merged('switchVerbs'),
    commandLeadingWrappers: merged('commandLeadingWrappers'),
    statusPhrases: merged('statusPhrases'),
    resultPhrases: merged('resultPhrases'),
    cancelPhrases: merged('cancelPhrases'),
    newConversationPhrases: merged('newConversationPhrases'),
  }
}

interface CachedRouting {
  revision: number
  value: VoiceRoutingCatalog
}

const routingCache = new Map<string, CachedRouting>()

function cacheKey(locale: string | undefined): string {
  return locale === undefined
    ? '__default__'
    : locale.trim().replaceAll('_', '-').toLowerCase()
}

/**
 * Resolves routing literals for a locale and merges the English technical
 * fallback so bilingual developer phrases remain safe. An omitted locale keeps
 * the historical bilingual Spanish/English behavior.
 */
export function mergedRoutingForLocale(locale?: string): VoiceRoutingCatalog {
  const revision = routingCacheRevision()
  const key = cacheKey(locale)
  const cached = routingCache.get(key)
  if (cached !== undefined && cached.revision === revision) {
    return cached.value
  }
  const en = resolveVoiceCatalog('en').routing
  let value: VoiceRoutingCatalog
  if (locale === undefined) {
    const es = resolveVoiceCatalog('es').routing
    value = mergeRouting(en, es)
  } else {
    value = mergeRouting(resolveVoiceCatalog(locale).routing, en)
  }
  if (routingCache.size > 0) {
    const first = routingCache.values().next().value
    if (first !== undefined && first.revision !== revision) {
      routingCache.clear()
    }
  }
  routingCache.set(key, { revision, value })
  return value
}

export interface TargetRoutingMatchers {
  leadingTargetFiller: RegExp
  singleLeadingTargetFiller: RegExp
  compoundTarget: RegExp
  reverseCompoundTarget: RegExp
  workspaceTargetPrefix: RegExp
  agentTargetPrefix: RegExp
  workspaceQualifierPrefix: RegExp
  agentQualifierPrefix: RegExp
}

interface CachedMatchers {
  revision: number
  value: TargetRoutingMatchers
}

const matcherCache = new Map<string, CachedMatchers>()

function alternation(values: readonly string[]): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map((value) => escapeRegExp(value))
    .join('|')
}

function compoundMatcher(values: readonly string[]): RegExp {
  const separators = alternation(values)
  if (separators === '') {
    return /(?!)/iu
  }
  return new RegExp(`(?:^|\\s)(?:${separators})\\s+(.+)$`, 'iu')
}

function buildTargetMatchers(
  routing: VoiceRoutingCatalog,
): TargetRoutingMatchers {
  const fillers = alternation(routing.targetFillers)
  const singleFillers = alternation(routing.singleTargetFillers)
  const workspaceKeywords = alternation(routing.workspaceKeywords)
  const agentKeywords = alternation(routing.agentKeywords)
  const qualifierPrefix = `(?:(?:${fillers})\\s+)?`
  return {
    leadingTargetFiller: new RegExp(`^(?:(?:${fillers})\\s+)+`, 'iu'),
    singleLeadingTargetFiller: new RegExp(`^(?:${singleFillers})\\s+`, 'iu'),
    compoundTarget: compoundMatcher(routing.compoundSeparators),
    reverseCompoundTarget: compoundMatcher(routing.reverseCompoundSeparators),
    workspaceTargetPrefix: new RegExp(
      `^${qualifierPrefix}(?:${workspaceKeywords})\\s+(.+)$`,
      'iu',
    ),
    agentTargetPrefix: new RegExp(
      `^${qualifierPrefix}(?:${agentKeywords})\\s+(.+)$`,
      'iu',
    ),
    workspaceQualifierPrefix: new RegExp(
      `^${qualifierPrefix}(?:${workspaceKeywords})\\s+`,
      'iu',
    ),
    agentQualifierPrefix: new RegExp(
      `^${qualifierPrefix}(?:${agentKeywords})\\s+`,
      'iu',
    ),
  }
}

export function targetMatchersForLocale(
  locale?: string,
): TargetRoutingMatchers {
  const revision = routingCacheRevision()
  const key = cacheKey(locale)
  const cached = matcherCache.get(key)
  if (cached !== undefined && cached.revision === revision) {
    return cached.value
  }
  const routing = mergedRoutingForLocale(locale)
  const value = buildTargetMatchers(routing)
  if (matcherCache.size > 0) {
    const first = matcherCache.values().next().value
    if (first !== undefined && first.revision !== revision) {
      matcherCache.clear()
    }
  }
  matcherCache.set(key, { revision, value })
  return value
}

interface SpokenToken {
  raw: string
  normalized: string
  start: number
  end: number
}

function spokenTokens(input: string): SpokenToken[] {
  return [...input.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({
    raw: match[0],
    normalized: normalizeSpokenTerm(match[0]),
    start: match.index,
    end: match.index + match[0].length,
  }))
}

function isProtectedEntityInput(
  normalizedInput: string,
  protectedEntities: readonly MatchableEntity[],
): boolean {
  if (normalizedInput === '') {
    return false
  }
  const compactInput = normalizedInput.replace(/\s+/g, '')
  return protectedEntities.some((entity) =>
    [entity.id, entity.displayName, ...entity.aliases].some((candidate) => {
      const normalizedCandidate = normalizeSpokenTerm(candidate)
      return (
        normalizedCandidate === normalizedInput ||
        normalizedCandidate.replace(/\s+/g, '') === compactInput
      )
    }),
  )
}

function keywordMatches(candidate: string, keyword: string): boolean {
  if (candidate === '' || keyword === '') {
    return false
  }
  const distance = damerauLevenshtein(candidate, keyword)
  if (distance === 0) {
    return true
  }
  if (keyword.length >= 8) {
    return distance <= 2
  }
  if (keyword.length >= 5) {
    return distance <= 1
  }
  return false
}

export interface FuzzyKeywordPrefixResult {
  matched: boolean
  remainder: string
}

/**
 * Strips a leading locale keyword (optionally preceded by one filler) from a
 * target hint while tolerating conservative ASR misspellings. Exact or compact
 * entity names are never stripped.
 */
export function stripFuzzyKeywordPrefix(
  input: string,
  keywords: readonly string[],
  fillers: readonly string[],
  protectedEntities: readonly MatchableEntity[],
): FuzzyKeywordPrefixResult {
  const noMatch: FuzzyKeywordPrefixResult = { matched: false, remainder: input }
  const normalizedInput = normalizeSpokenTerm(input)
  if (
    normalizedInput === '' ||
    isProtectedEntityInput(normalizedInput, protectedEntities)
  ) {
    return noMatch
  }

  const tokens = spokenTokens(input)
  if (tokens.length === 0) {
    return noMatch
  }

  const normalizedFillers = fillers
    .map((filler) => normalizeSpokenTerm(filler))
    .filter((filler) => filler !== '')
    .sort((a, b) => b.length - a.length)

  let offset = 0
  for (const filler of normalizedFillers) {
    const fillerTokens = filler.split(' ')
    if (
      fillerTokens.length <= tokens.length &&
      fillerTokens.every((token, index) => tokens[index]?.normalized === token)
    ) {
      offset = fillerTokens.length
      break
    }
  }

  const available = tokens.slice(offset)
  if (available.length === 0) {
    return noMatch
  }

  const normalizedKeywords = keywords
    .map((keyword) => normalizeSpokenTerm(keyword).replace(/\s+/g, ''))
    .filter((keyword) => keyword !== '')

  const remainderFrom = (matchedTokens: number): FuzzyKeywordPrefixResult => {
    const next = available.slice(matchedTokens)
    return {
      matched: true,
      remainder: next.map((token) => token.raw).join(' '),
    }
  }

  const first = available[0]!.normalized
  if (normalizedKeywords.some((keyword) => keywordMatches(first, keyword))) {
    return remainderFrom(1)
  }
  if (available.length >= 2) {
    const firstTwo = `${available[0]!.normalized}${available[1]!.normalized}`
    if (
      normalizedKeywords.some((keyword) => keywordMatches(firstTwo, keyword))
    ) {
      return remainderFrom(2)
    }
  }
  return noMatch
}

export interface FuzzySeparatorSplit {
  left: string
  right: string
}

function separatorTokens(
  input: string,
): Array<{ normalized: string; start: number; end: number }> {
  return [...input.matchAll(/\S+/gu)].map((match) => ({
    normalized: normalizeSpokenTerm(match[0]).replace(/\s+/g, ''),
    start: match.index,
    end: match.index + match[0].length,
  }))
}

/**
 * Splits a target hint around a compound separator once exact matching failed,
 * tolerating conservative ASR noise in multi-character separator words.
 */
export function splitAtFuzzySeparator(
  input: string,
  separators: readonly string[],
  protectedEntities: readonly MatchableEntity[] = [],
): FuzzySeparatorSplit | null {
  if (
    protectedEntities.length > 0 &&
    isProtectedEntityInput(normalizeSpokenTerm(input), protectedEntities)
  ) {
    return null
  }
  const tokens = separatorTokens(input)
  if (tokens.length < 2) {
    return null
  }
  const candidates = separators
    .map((separator) => normalizeSpokenTerm(separator).replace(/\s+/g, ''))
    .filter((separator) => separator !== '')
    .sort((a, b) => b.length - a.length)

  for (let start = 1; start < tokens.length - 1; start += 1) {
    for (let length = 1; start + length < tokens.length; length += 1) {
      const windowCompact = tokens
        .slice(start, start + length)
        .map((token) => token.normalized)
        .join('')
      for (const separator of candidates) {
        const distance = damerauLevenshtein(windowCompact, separator)
        const accepted =
          distance === 0 || (separator.length >= 5 && distance <= 1)
        if (!accepted) {
          continue
        }
        const left = input.slice(0, tokens[start]!.start).trim()
        const right = input.slice(tokens[start + length - 1]!.end).trim()
        if (left !== '' && right !== '') {
          return { left, right }
        }
      }
    }
  }
  return null
}

export interface RoutingWordSets {
  leadingNoise: Set<string>
  postAgentConnectors: Set<string>
  commonWords: Set<string>
}

interface CachedWordSets {
  revision: number
  value: RoutingWordSets
}

const wordSetCache = new Map<string, CachedWordSets>()

export function routingWordSetsForLocale(
  locale: string | undefined,
): RoutingWordSets {
  const revision = routingCacheRevision()
  const key = cacheKey(locale)
  const cached = wordSetCache.get(key)
  if (cached !== undefined && cached.revision === revision) {
    return cached.value
  }
  const routing = mergedRoutingForLocale(locale)
  const normalizedSet = (values: readonly string[]): Set<string> =>
    new Set(values.map(normalizeSpokenTerm))
  const value: RoutingWordSets = {
    leadingNoise: normalizedSet(routing.leadingNoise),
    postAgentConnectors: new Set(
      routing.postAgentConnectors.map((word) => word.toLowerCase()),
    ),
    commonWords: normalizedSet(routing.commonWords),
  }
  if (wordSetCache.size > 0) {
    const first = wordSetCache.values().next().value
    if (first !== undefined && first.revision !== revision) {
      wordSetCache.clear()
    }
  }
  wordSetCache.set(key, { revision, value })
  return value
}
