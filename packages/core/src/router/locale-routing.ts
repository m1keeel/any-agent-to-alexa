import {
  routingCacheRevision,
  resolveVoiceCatalog,
  type VoiceRoutingCatalog,
} from '../voice/catalog.js'
import { normalizeSpokenTerm } from './matching.js'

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
