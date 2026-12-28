import {
  mergedRoutingForLocale,
  stripFuzzyKeywordPrefix,
} from './locale-routing.js'
import {
  damerauLevenshtein,
  matchSpokenEntity,
  normalizeSpokenTerm,
  type MatchableEntity,
} from './matching.js'
import type { ResolveRouterInput, RouterResolution } from './index.js'

export type RescuedCommand =
  | { kind: 'status' }
  | { kind: 'result' }
  | { kind: 'cancel_job' }
  | { kind: 'new_conversation' }
  | { kind: 'start_switch'; targetKind: 'agent' | 'workspace' | 'any' }
  | {
      kind: 'switch_target'
      targetKind: 'agent' | 'workspace' | 'any'
      targetHint: string
      resolved?: {
        agentId?: string
        agentDisplayName?: string
        workspaceId?: string
        workspaceDisplayName?: string
      }
    }

export interface CommandRescueResolver {
  resolve(input: ResolveRouterInput): RouterResolution
  enabledAgentEntities(): MatchableEntity[]
  workspaceEntities(): MatchableEntity[]
  agentDisplayName?(agentId: string): string | undefined
  workspaceDisplayName?(
    workspaceId: string | null | undefined,
  ): string | undefined
}

export interface ClassifyRescuedCommandInput {
  query: string
  locale: string
  userId: string
  resolver: CommandRescueResolver
  hasActiveJob: boolean
}

function wordCount(value: string): number {
  return value === '' ? 0 : value.split(' ').filter(Boolean).length
}

function stripLeadingPhrases(
  input: string,
  phrases: readonly string[],
  maxPhrases: number,
): string {
  const normalizedPhrases = [
    ...new Set(
      phrases.map(normalizeSpokenTerm).filter((phrase) => phrase !== ''),
    ),
  ].sort((a, b) => b.length - a.length)
  let current = input
  for (let index = 0; index < maxPhrases; index += 1) {
    let stripped = false
    for (const phrase of normalizedPhrases) {
      if (current === phrase) {
        current = ''
        stripped = true
        break
      }
      if (current.startsWith(`${phrase} `)) {
        current = current.slice(phrase.length).trim()
        stripped = true
        break
      }
    }
    if (!stripped) {
      break
    }
  }
  return current
}

function matchesShortPhrase(candidate: string, phrase: string): boolean {
  const normalizedPhrase = normalizeSpokenTerm(phrase)
  if (normalizedPhrase === '') {
    return false
  }
  if (candidate === normalizedPhrase) {
    return true
  }
  if (candidate.length < 7 || normalizedPhrase.length < 7) {
    return false
  }
  if (Math.abs(wordCount(candidate) - wordCount(normalizedPhrase)) > 1) {
    return false
  }
  return damerauLevenshtein(candidate, normalizedPhrase) <= 1
}

function stripLeadingFiller(input: string, fillers: readonly string[]): string {
  const tokens = input.split(' ').filter(Boolean)
  if (tokens.length === 0) {
    return ''
  }
  const normalizedFillers = new Set(
    fillers.map(normalizeSpokenTerm).filter((filler) => filler !== ''),
  )
  if (normalizedFillers.has(tokens[0]!)) {
    return tokens.slice(1).join(' ')
  }
  return input
}

export function classifyRescuedCommand(
  input: ClassifyRescuedCommandInput,
): RescuedCommand | null {
  const normalizedQuery = normalizeSpokenTerm(input.query)
  if (normalizedQuery === '' || /\p{N}/u.test(normalizedQuery)) {
    return null
  }

  const routing = mergedRoutingForLocale(input.locale)
  const stripped = stripLeadingPhrases(
    normalizedQuery,
    routing.commandLeadingWrappers,
    2,
  )
  if (stripped === '') {
    return null
  }

  if (wordCount(stripped) <= 7) {
    if (
      routing.statusPhrases.some((phrase) =>
        matchesShortPhrase(stripped, phrase),
      )
    ) {
      return { kind: 'status' }
    }
    if (
      routing.resultPhrases.some((phrase) =>
        matchesShortPhrase(stripped, phrase),
      )
    ) {
      return { kind: 'result' }
    }
    const cancelPhrase = routing.cancelPhrases.find((phrase) =>
      matchesShortPhrase(stripped, phrase),
    )
    if (
      cancelPhrase !== undefined &&
      (input.hasActiveJob || wordCount(normalizeSpokenTerm(cancelPhrase)) >= 2)
    ) {
      return { kind: 'cancel_job' }
    }
    if (
      routing.newConversationPhrases.some((phrase) =>
        matchesShortPhrase(stripped, phrase),
      )
    ) {
      return { kind: 'new_conversation' }
    }
  }

  const switchVerbs = [
    ...new Set(
      routing.switchVerbs
        .map(normalizeSpokenTerm)
        .filter((verb) => verb !== ''),
    ),
  ].sort((a, b) => b.length - a.length)
  const matchedVerb = switchVerbs.find(
    (verb) => stripped === verb || stripped.startsWith(`${verb} `),
  )
  if (matchedVerb === undefined) {
    return null
  }

  const remainder = stripped.slice(matchedVerb.length).trim()
  if (remainder === '') {
    return { kind: 'start_switch', targetKind: 'any' }
  }

  const candidate = stripLeadingFiller(remainder, routing.targetFillers)
  if (candidate === '') {
    return null
  }

  const agentEntities = input.resolver.enabledAgentEntities()
  const workspaceEntities = input.resolver.workspaceEntities()
  const protectedEntities = [...agentEntities, ...workspaceEntities]

  const agentKeywordOnly = stripFuzzyKeywordPrefix(
    candidate,
    routing.agentKeywords,
    [],
    protectedEntities,
  )
  if (agentKeywordOnly.matched && agentKeywordOnly.remainder.trim() === '') {
    return { kind: 'start_switch', targetKind: 'agent' }
  }
  const workspaceKeywordOnly = stripFuzzyKeywordPrefix(
    candidate,
    routing.workspaceKeywords,
    [],
    protectedEntities,
  )
  if (
    workspaceKeywordOnly.matched &&
    workspaceKeywordOnly.remainder.trim() === ''
  ) {
    return { kind: 'start_switch', targetKind: 'workspace' }
  }

  if (wordCount(remainder) > 8) {
    return null
  }

  const agentPrefix = stripFuzzyKeywordPrefix(
    candidate,
    routing.agentKeywords,
    routing.targetFillers,
    protectedEntities,
  )
  const workspacePrefix = stripFuzzyKeywordPrefix(
    candidate,
    routing.workspaceKeywords,
    routing.targetFillers,
    protectedEntities,
  )
  const agentKeywordPrefix =
    agentPrefix.matched && agentPrefix.remainder.trim() !== ''
  const workspaceKeywordPrefix =
    workspacePrefix.matched && workspacePrefix.remainder.trim() !== ''
  const agentNamed = matchSpokenEntity(agentEntities, candidate).ok
  const workspaceNamed = matchSpokenEntity(workspaceEntities, candidate).ok
  const agentExplicit = agentKeywordPrefix || agentNamed
  const workspaceExplicit = workspaceKeywordPrefix || workspaceNamed

  const resolution = input.resolver.resolve({
    userId: input.userId,
    locale: input.locale,
    targetHint: remainder,
  })

  if (!resolution.ok) {
    if (!agentKeywordPrefix && !workspaceKeywordPrefix) {
      return null
    }
    return {
      kind: 'switch_target',
      targetKind:
        resolution.hintKind ??
        (agentKeywordPrefix && !workspaceKeywordPrefix
          ? 'agent'
          : workspaceKeywordPrefix && !agentKeywordPrefix
            ? 'workspace'
            : 'any'),
      targetHint: remainder,
    }
  }

  const current = input.resolver.resolve({
    userId: input.userId,
    locale: input.locale,
  })
  const currentAgentId = current.ok ? current.agentId : undefined
  const currentWorkspaceId = current.ok ? (current.workspaceId ?? null) : null
  const agentChanged = currentAgentId !== resolution.agentId
  const workspaceChanged =
    currentWorkspaceId !== (resolution.workspaceId ?? null)
  const includeAgent = agentExplicit || agentChanged
  const includeWorkspace = resolution.workspaceId !== null

  const resolved: NonNullable<
    Extract<RescuedCommand, { kind: 'switch_target' }>['resolved']
  > = {}
  if (includeAgent) {
    resolved.agentId = resolution.agentId
    const displayName = input.resolver.agentDisplayName?.(resolution.agentId)
    if (displayName !== undefined) {
      resolved.agentDisplayName = displayName
    }
  }
  if (includeWorkspace && resolution.workspaceId !== null) {
    resolved.workspaceId = resolution.workspaceId
    const displayName = input.resolver.workspaceDisplayName?.(
      resolution.workspaceId,
    )
    if (displayName !== undefined) {
      resolved.workspaceDisplayName = displayName
    }
  }

  let targetKind: 'agent' | 'workspace' | 'any' = 'any'
  if (agentExplicit && !workspaceExplicit) {
    targetKind = 'agent'
  } else if (workspaceExplicit && !agentExplicit) {
    targetKind = 'workspace'
  } else if (!agentExplicit && !workspaceExplicit) {
    if (agentChanged && !workspaceChanged) {
      targetKind = 'agent'
    } else if (workspaceChanged && !agentChanged) {
      targetKind = 'workspace'
    }
  }

  return {
    kind: 'switch_target',
    targetKind,
    targetHint: remainder,
    resolved,
  }
}
