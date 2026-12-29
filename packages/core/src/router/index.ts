import type { BridgeConfig } from '../config/index.js'
import type { UserContextRecord } from '../contracts/index.js'
import type { SqliteStore } from '../storage/index.js'
import {
  isExactOrCompactPreparedEntityMatch,
  matchPreparedSpokenEntity,
  prepareMatchableEntities,
  type MatchableEntity,
  type PreparedMatchableEntity,
} from './matching.js'
import {
  mergedRoutingForLocale,
  splitAtFuzzySeparator,
  stripFuzzyKeywordPrefix,
  targetMatchersForLocale,
  type TargetRoutingMatchers,
} from './locale-routing.js'
import type { VoiceRoutingCatalog } from '../voice/catalog.js'

export interface ResolveRouterInput {
  userId: string
  agentHint?: string
  workspaceHint?: string
  targetHint?: string
  locale?: string
}

export type HintKind = 'agent' | 'workspace' | 'any'

export type TargetResolution =
  | { ok: true; agentHint?: string; workspaceHint?: string }
  | {
      ok: false
      errorCode: 'AGENT_NOT_FOUND' | 'WORKSPACE_NOT_FOUND' | 'AMBIGUOUS_MATCH'
      hintKind?: HintKind
    }

export type RouterResolution =
  | {
      ok: true
      agentId: string
      workspaceId: string | null
      usedWorkspaceDefaultAgent?: boolean
    }
  | {
      ok: false
      errorCode:
        | 'AGENT_NOT_FOUND'
        | 'WORKSPACE_NOT_FOUND'
        | 'AMBIGUOUS_MATCH'
        | 'AGENT_NOT_SPECIFIED'
      hintKind?: HintKind
    }

function normalizedHint(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function toEntities(
  entries: Record<string, { displayName: string; aliases: string[] }>,
): MatchableEntity[] {
  return Object.entries(entries).map(([id, entry]) => ({
    id,
    displayName: entry.displayName,
    aliases: entry.aliases,
  }))
}

function toEnabledAgentEntities(
  agents: BridgeConfig['agents'],
): MatchableEntity[] {
  const entities: MatchableEntity[] = []
  for (const [id, agent] of Object.entries(agents)) {
    if (agent.enabled) {
      entities.push({
        id,
        displayName: agent.displayName,
        aliases: agent.aliases,
      })
    }
  }
  return entities
}

function stripLeadingTargetFiller(
  value: string,
  matchers: TargetRoutingMatchers,
): string {
  return value.replace(matchers.leadingTargetFiller, '').trim()
}

function stripSingleLeadingTargetFiller(
  value: string,
  matchers: TargetRoutingMatchers,
): string {
  return value.replace(matchers.singleLeadingTargetFiller, '').trim()
}

/**
 * Resolves spoken agent and workspace names using exact, compact and fuzzy
 * matching, then falls back to active context/defaults only when the user did
 * not explicitly name a target.
 */
export class AgentWorkspaceResolver {
  private readonly config: BridgeConfig
  private readonly store: Pick<
    SqliteStore,
    'getUserContext' | 'upsertUserContext'
  >
  private readonly cachedEnabledAgents: MatchableEntity[]
  private readonly cachedWorkspaces: MatchableEntity[]
  private readonly cachedProtectedEntities: MatchableEntity[]
  private readonly preparedEnabledAgents: PreparedMatchableEntity[]
  private readonly preparedWorkspaces: PreparedMatchableEntity[]

  constructor(
    config: BridgeConfig,
    store: Pick<SqliteStore, 'getUserContext' | 'upsertUserContext'>,
  ) {
    this.config = config
    this.store = store
    this.cachedEnabledAgents = toEnabledAgentEntities(config.agents)
    this.cachedWorkspaces = toEntities(config.workspaces)
    this.cachedProtectedEntities = [
      ...this.cachedEnabledAgents,
      ...this.cachedWorkspaces,
    ]
    this.preparedEnabledAgents = prepareMatchableEntities(
      this.cachedEnabledAgents,
    )
    this.preparedWorkspaces = prepareMatchableEntities(this.cachedWorkspaces)
  }

  enabledAgentEntities(): MatchableEntity[] {
    return [...this.cachedEnabledAgents]
  }

  workspaceEntities(): MatchableEntity[] {
    return [...this.cachedWorkspaces]
  }

  resolve(input: ResolveRouterInput): RouterResolution {
    const context = this.store.getUserContext(input.userId)
    const usesTargetHint =
      input.agentHint === undefined && input.workspaceHint === undefined
    const target: TargetResolution = usesTargetHint
      ? this.resolveTargetHints(input.targetHint, input.locale)
      : { ok: true }
    if (!target.ok) {
      return target
    }

    const workspaceHint = target.workspaceHint ?? input.workspaceHint
    const agentHint = target.agentHint ?? input.agentHint
    const workspace = this.resolveWorkspace(workspaceHint, context)
    if (!workspace.ok) {
      return workspace
    }

    const normalizedAgentHint = normalizedHint(agentHint)
    if (normalizedAgentHint !== undefined) {
      const agent = this.resolveAgentHint(
        normalizedAgentHint,
        this.preparedEnabledAgents,
      )
      if (!agent.ok) {
        return agent
      }
      return {
        ok: true,
        agentId: agent.agentId,
        workspaceId: workspace.workspaceId,
      }
    }

    const switchedWorkspace = normalizedHint(workspaceHint) !== undefined
    if (switchedWorkspace && workspace.workspaceId !== null) {
      const workspaceDefault =
        this.config.workspaces[workspace.workspaceId]?.defaultAgentId
      if (this.isEnabledAgent(workspaceDefault)) {
        return {
          ok: true,
          agentId: workspaceDefault,
          workspaceId: workspace.workspaceId,
          usedWorkspaceDefaultAgent: true,
        }
      }
    }

    const agent = this.resolveStickyAgent(workspace.workspaceId, context)
    if (!agent.ok) {
      return agent
    }

    return {
      ok: true,
      agentId: agent.agentId,
      workspaceId: workspace.workspaceId,
    }
  }

  /**
   * Parses the single `AMAZON.SearchQuery` target captured by
   * `SwitchContextIntent` into explicit agent/workspace hints.
   */
  private resolveTargetHints(
    targetHint: string | undefined,
    locale?: string,
  ): TargetResolution {
    const normalized = normalizedHint(targetHint)
    if (normalized === undefined) {
      return { ok: true }
    }
    const matchers = targetMatchersForLocale(locale)
    const routing = mergedRoutingForLocale(locale)

    const cleaned = stripLeadingTargetFiller(normalized, matchers)
    const result =
      cleaned === ''
        ? ({
            ok: false,
            errorCode: 'AGENT_NOT_FOUND',
            hintKind: 'any',
          } as const)
        : this.resolveCleanedTarget(cleaned, matchers, routing)
    if (
      result.ok ||
      (result.errorCode !== 'AGENT_NOT_FOUND' &&
        result.errorCode !== 'WORKSPACE_NOT_FOUND')
    ) {
      return result
    }

    // A multi-token filler strip can consume a real short name ("la", "in box").
    // Retry with one leading preposition before failing.
    const singleCleaned = stripSingleLeadingTargetFiller(normalized, matchers)
    if (singleCleaned === '' || singleCleaned === cleaned) {
      return result
    }
    const fallback = this.resolveCleanedTarget(singleCleaned, matchers, routing)
    return fallback.ok ? fallback : result
  }

  private stripQualifier(
    value: string,
    exactPrefix: RegExp,
    keywords: readonly string[],
    routing: VoiceRoutingCatalog,
    protectedEntities: readonly MatchableEntity[],
  ): string {
    const trimmed = value.trim()
    if (trimmed === '') {
      return ''
    }
    const exact = trimmed.replace(exactPrefix, '').trim()
    if (exact !== trimmed && exact !== '') {
      return exact
    }
    const fuzzy = stripFuzzyKeywordPrefix(
      trimmed,
      keywords,
      routing.targetFillers,
      protectedEntities,
    )
    if (fuzzy.matched && fuzzy.remainder.trim() !== '') {
      return fuzzy.remainder.trim()
    }
    return trimmed
  }

  private stripPrefixedTarget(
    value: string,
    exactPrefix: RegExp,
    keywords: readonly string[],
    routing: VoiceRoutingCatalog,
    protectedEntities: readonly MatchableEntity[],
  ): string | null {
    const trimmed = value.trim()
    const exact = exactPrefix.exec(trimmed)
    if (exact !== null) {
      const hint = exact[1]?.trim() ?? ''
      return hint === '' ? null : hint
    }
    const fuzzy = stripFuzzyKeywordPrefix(
      trimmed,
      keywords,
      routing.targetFillers,
      protectedEntities,
    )
    if (!fuzzy.matched) {
      return null
    }
    const hint = fuzzy.remainder.trim()
    return hint === '' ? null : hint
  }

  private matchCompoundParts(
    leftRaw: string,
    rightRaw: string,
    orientation: 'agent_workspace' | 'workspace_agent',
    matchers: TargetRoutingMatchers,
    routing: VoiceRoutingCatalog,
    protectedEntities: readonly MatchableEntity[],
    agentEntities: readonly PreparedMatchableEntity[],
    workspaceEntities: readonly PreparedMatchableEntity[],
  ): TargetResolution | null {
    const leftTrimmed = leftRaw.trim()
    const rightTrimmed = rightRaw.trim()
    if (leftTrimmed === '' || rightTrimmed === '') {
      return null
    }
    const left =
      orientation === 'agent_workspace'
        ? this.stripQualifier(
            leftTrimmed,
            matchers.agentQualifierPrefix,
            routing.agentKeywords,
            routing,
            protectedEntities,
          )
        : this.stripQualifier(
            leftTrimmed,
            matchers.workspaceQualifierPrefix,
            routing.workspaceKeywords,
            routing,
            protectedEntities,
          )
    const right =
      orientation === 'agent_workspace'
        ? this.stripQualifier(
            rightTrimmed,
            matchers.workspaceQualifierPrefix,
            routing.workspaceKeywords,
            routing,
            protectedEntities,
          )
        : this.stripQualifier(
            rightTrimmed,
            matchers.agentQualifierPrefix,
            routing.agentKeywords,
            routing,
            protectedEntities,
          )
    if (left === '' || right === '') {
      return null
    }
    if (orientation === 'agent_workspace') {
      const agentMatch = matchPreparedSpokenEntity(agentEntities, left)
      const workspaceMatch = matchPreparedSpokenEntity(workspaceEntities, right)
      if (agentMatch.ok && workspaceMatch.ok) {
        return { ok: true, agentHint: left, workspaceHint: right }
      }
      if (!agentMatch.ok) {
        return {
          ok: false,
          errorCode:
            agentMatch.errorCode === 'AMBIGUOUS_MATCH'
              ? 'AMBIGUOUS_MATCH'
              : 'AGENT_NOT_FOUND',
          hintKind: 'agent',
        }
      }
      if (!workspaceMatch.ok) {
        return {
          ok: false,
          errorCode:
            workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
              ? 'AMBIGUOUS_MATCH'
              : 'WORKSPACE_NOT_FOUND',
          hintKind: 'workspace',
        }
      }
      return { ok: true, agentHint: left, workspaceHint: right }
    }
    const workspaceMatch = matchPreparedSpokenEntity(workspaceEntities, left)
    const agentMatch = matchPreparedSpokenEntity(agentEntities, right)
    if (workspaceMatch.ok && agentMatch.ok) {
      return { ok: true, agentHint: right, workspaceHint: left }
    }
    if (!workspaceMatch.ok) {
      return {
        ok: false,
        errorCode:
          workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'WORKSPACE_NOT_FOUND',
        hintKind: 'workspace',
      }
    }
    if (!agentMatch.ok) {
      return {
        ok: false,
        errorCode:
          agentMatch.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'AGENT_NOT_FOUND',
        hintKind: 'agent',
      }
    }
    return { ok: true, agentHint: right, workspaceHint: left }
  }

  private resolveCleanedTarget(
    cleaned: string,
    matchers: TargetRoutingMatchers,
    routing: VoiceRoutingCatalog,
  ): TargetResolution {
    const agentEntities = this.preparedEnabledAgents
    const workspaceEntities = this.preparedWorkspaces
    const protectedEntities = this.cachedProtectedEntities
    const agentExact = isExactOrCompactPreparedEntityMatch(
      agentEntities,
      cleaned,
    )
    const workspaceExact = isExactOrCompactPreparedEntityMatch(
      workspaceEntities,
      cleaned,
    )
    // Exact/compact protection for the full input was checked above, so
    // top-level fuzzy separators and prefixes cannot be protected entities.
    const topLevelProtectedEntities: readonly MatchableEntity[] = []
    if (agentExact || workspaceExact) {
      if (agentExact && workspaceExact) {
        return { ok: false, errorCode: 'AMBIGUOUS_MATCH', hintKind: 'any' }
      }
      return agentExact
        ? { ok: true, agentHint: cleaned }
        : { ok: true, workspaceHint: cleaned }
    }
    let compoundFailure: TargetResolution | null = null
    let exactSeparatorMatched = false

    // Compound "<agent> <separator> <workspace>" targets.
    const compound = matchers.compoundTarget.exec(cleaned)
    if (compound !== null && compound.index > 0) {
      exactSeparatorMatched = true
      const outcome = this.matchCompoundParts(
        cleaned.slice(0, compound.index).trim(),
        compound[1]?.trim() ?? '',
        'agent_workspace',
        matchers,
        routing,
        protectedEntities,
        agentEntities,
        workspaceEntities,
      )
      if (outcome?.ok === true) {
        return outcome
      }
      if (outcome !== null) {
        compoundFailure = outcome
      }
    }

    // Reverse compound "<workspace> <separator> <agent>" targets.
    const reverseCompound = matchers.reverseCompoundTarget.exec(cleaned)
    if (reverseCompound !== null && reverseCompound.index > 0) {
      exactSeparatorMatched = true
      const outcome = this.matchCompoundParts(
        cleaned.slice(0, reverseCompound.index).trim(),
        reverseCompound[1]?.trim() ?? '',
        'workspace_agent',
        matchers,
        routing,
        protectedEntities,
        agentEntities,
        workspaceEntities,
      )
      if (outcome?.ok === true) {
        return outcome
      }
      if (outcome !== null && compoundFailure === null) {
        compoundFailure = outcome
      }
    }

    // Fuzzy separator matches when exact separators did not match at all.
    if (!exactSeparatorMatched && /\s/.test(cleaned)) {
      const compoundSplit = splitAtFuzzySeparator(
        cleaned,
        routing.compoundSeparators,
        topLevelProtectedEntities,
      )
      if (compoundSplit !== null) {
        const outcome = this.matchCompoundParts(
          compoundSplit.left,
          compoundSplit.right,
          'agent_workspace',
          matchers,
          routing,
          protectedEntities,
          agentEntities,
          workspaceEntities,
        )
        if (outcome?.ok === true) {
          return outcome
        }
        if (outcome !== null && compoundFailure === null) {
          compoundFailure = outcome
        }
      }
      const reverseSplit = splitAtFuzzySeparator(
        cleaned,
        routing.reverseCompoundSeparators,
        topLevelProtectedEntities,
      )
      if (reverseSplit !== null) {
        const outcome = this.matchCompoundParts(
          reverseSplit.left,
          reverseSplit.right,
          'workspace_agent',
          matchers,
          routing,
          protectedEntities,
          agentEntities,
          workspaceEntities,
        )
        if (outcome?.ok === true) {
          return outcome
        }
        if (outcome !== null && compoundFailure === null) {
          compoundFailure = outcome
        }
      }
    }

    // Explicit "proyecto/workspace/repo <name>" targets.
    const workspaceHint = this.stripPrefixedTarget(
      cleaned,
      matchers.workspaceTargetPrefix,
      routing.workspaceKeywords,
      routing,
      topLevelProtectedEntities,
    )
    if (workspaceHint !== null) {
      const match = matchPreparedSpokenEntity(workspaceEntities, workspaceHint)
      if (match.ok) {
        return { ok: true, workspaceHint }
      }
      if (compoundFailure !== null) {
        return compoundFailure
      }
      return {
        ok: false,
        errorCode:
          match.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'WORKSPACE_NOT_FOUND',
        hintKind: 'workspace',
      }
    }

    // Explicit "agente/agent <name>" targets.
    const agentHint = this.stripPrefixedTarget(
      cleaned,
      matchers.agentTargetPrefix,
      routing.agentKeywords,
      routing,
      topLevelProtectedEntities,
    )
    if (agentHint !== null) {
      const match = matchPreparedSpokenEntity(agentEntities, agentHint)
      if (match.ok) {
        return { ok: true, agentHint }
      }
      if (compoundFailure !== null) {
        return compoundFailure
      }
      return {
        ok: false,
        errorCode:
          match.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'AGENT_NOT_FOUND',
        hintKind: 'agent',
      }
    }

    // Unqualified target: prefer a positive exact hit on one side over fuzzy
    // matches on both agents and workspaces.
    const agentMatch = matchPreparedSpokenEntity(agentEntities, cleaned)
    const workspaceMatch = matchPreparedSpokenEntity(workspaceEntities, cleaned)
    if (agentMatch.ok && !workspaceMatch.ok) {
      return workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
        ? { ok: false, errorCode: 'AMBIGUOUS_MATCH', hintKind: 'any' }
        : { ok: true, agentHint: cleaned }
    }
    if (workspaceMatch.ok && !agentMatch.ok) {
      return agentMatch.errorCode === 'AMBIGUOUS_MATCH'
        ? { ok: false, errorCode: 'AMBIGUOUS_MATCH', hintKind: 'any' }
        : { ok: true, workspaceHint: cleaned }
    }
    if (agentMatch.ok && workspaceMatch.ok) {
      return { ok: false, errorCode: 'AMBIGUOUS_MATCH', hintKind: 'any' }
    }
    if (
      (!agentMatch.ok && agentMatch.errorCode === 'AMBIGUOUS_MATCH') ||
      (!workspaceMatch.ok && workspaceMatch.errorCode === 'AMBIGUOUS_MATCH')
    ) {
      return { ok: false, errorCode: 'AMBIGUOUS_MATCH', hintKind: 'any' }
    }
    return (
      compoundFailure ?? {
        ok: false,
        errorCode: 'AGENT_NOT_FOUND',
        hintKind: 'any',
      }
    )
  }

  agentDisplayName(agentId: string): string | undefined {
    return this.config.agents[agentId]?.displayName
  }

  workspaceDisplayName(
    workspaceId: string | null | undefined,
  ): string | undefined {
    if (workspaceId === null || workspaceId === undefined) {
      return undefined
    }
    return this.config.workspaces[workspaceId]?.displayName
  }

  resolveAndPersist(input: ResolveRouterInput): RouterResolution {
    const result = this.resolve(input)
    if (result.ok) {
      this.persistContext(input.userId, result.agentId, result.workspaceId)
    }
    return result
  }

  persistContext(
    userId: string,
    agentId: string,
    workspaceId: string | null,
  ): void {
    this.store.upsertUserContext(userId, {
      activeAgentId: agentId,
      activeWorkspaceId: workspaceId,
    })
  }

  private isEnabledAgent(
    agentId: string | null | undefined,
  ): agentId is string {
    return (
      agentId !== null &&
      agentId !== undefined &&
      this.config.agents[agentId]?.enabled === true
    )
  }

  private resolveAgentHint(
    hint: string,
    enabledAgents: readonly PreparedMatchableEntity[],
  ):
    | { ok: true; agentId: string }
    | {
        ok: false
        errorCode: 'AGENT_NOT_FOUND' | 'AMBIGUOUS_MATCH'
        hintKind: HintKind
      } {
    const match = matchPreparedSpokenEntity(enabledAgents, hint)
    if (!match.ok) {
      return {
        ok: false,
        errorCode:
          match.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'AGENT_NOT_FOUND',
        hintKind: 'agent',
      }
    }
    return { ok: true, agentId: match.id }
  }

  private resolveStickyAgent(
    workspaceId: string | null,
    context: UserContextRecord | null,
  ):
    | { ok: true; agentId: string }
    | { ok: false; errorCode: 'AGENT_NOT_SPECIFIED'; hintKind: HintKind } {
    const stickyAgentId = context?.activeAgentId
    if (this.isEnabledAgent(stickyAgentId)) {
      return { ok: true, agentId: stickyAgentId }
    }

    if (workspaceId !== null) {
      const workspaceDefault =
        this.config.workspaces[workspaceId]?.defaultAgentId
      if (this.isEnabledAgent(workspaceDefault)) {
        return { ok: true, agentId: workspaceDefault }
      }
    }

    if (this.isEnabledAgent(this.config.defaults.agentId)) {
      return { ok: true, agentId: this.config.defaults.agentId }
    }

    const enabledAgents = this.cachedEnabledAgents
    if (enabledAgents.length === 1) {
      return { ok: true, agentId: enabledAgents[0]!.id }
    }

    return { ok: false, errorCode: 'AGENT_NOT_SPECIFIED', hintKind: 'any' }
  }

  private resolveWorkspace(
    workspaceHint: string | undefined,
    context: UserContextRecord | null,
  ):
    | { ok: true; workspaceId: string | null }
    | {
        ok: false
        errorCode: 'WORKSPACE_NOT_FOUND' | 'AMBIGUOUS_MATCH'
        hintKind: HintKind
      } {
    const hint = normalizedHint(workspaceHint)

    if (hint !== undefined) {
      const match = matchPreparedSpokenEntity(this.preparedWorkspaces, hint)
      if (!match.ok) {
        return {
          ok: false,
          errorCode:
            match.errorCode === 'AMBIGUOUS_MATCH'
              ? 'AMBIGUOUS_MATCH'
              : 'WORKSPACE_NOT_FOUND',
          hintKind: 'workspace',
        }
      }
      return { ok: true, workspaceId: match.id }
    }

    if (
      context?.activeWorkspaceId !== null &&
      context?.activeWorkspaceId !== undefined &&
      context.activeWorkspaceId in this.config.workspaces
    ) {
      return { ok: true, workspaceId: context.activeWorkspaceId }
    }

    if (
      this.config.defaults.workspaceId !== undefined &&
      this.config.defaults.workspaceId in this.config.workspaces
    ) {
      return { ok: true, workspaceId: this.config.defaults.workspaceId }
    }

    return { ok: true, workspaceId: null }
  }
}

export {
  classifyRescuedCommand,
  type ClassifyRescuedCommandInput,
  type CommandRescueResolver,
  type RescuedCommand,
} from './command-rescue.js'
export {
  mergedRoutingForLocale,
  routingWordSetsForLocale,
  splitAtFuzzySeparator,
  stripFuzzyKeywordPrefix,
  targetMatchersForLocale,
  type FuzzyKeywordPrefixResult,
  type FuzzySeparatorSplit,
  type RoutingWordSets,
  type TargetRoutingMatchers,
} from './locale-routing.js'
