import type { BridgeConfig } from '../config/index.js'
import type { UserContextRecord } from '../contracts/index.js'
import type { SqliteStore } from '../storage/index.js'
import {
  matchSpokenEntity,
  normalizeSpokenTerm,
  type MatchableEntity,
} from './matching.js'
import {
  targetMatchersForLocale,
  type TargetRoutingMatchers,
} from './locale-routing.js'

export interface ResolveRouterInput {
  userId: string
  agentHint?: string
  workspaceHint?: string
  targetHint?: string
  locale?: string
}

type TargetResolution =
  | { ok: true; agentHint?: string; workspaceHint?: string }
  | {
      ok: false
      errorCode: 'AGENT_NOT_FOUND' | 'WORKSPACE_NOT_FOUND' | 'AMBIGUOUS_MATCH'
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

/** True when the hint exactly (or ignoring spaces) names an entity. */
function isExactOrCompactEntityMatch(
  entities: MatchableEntity[],
  hint: string,
): boolean {
  const normalizedHint = normalizeSpokenTerm(hint)
  if (normalizedHint === '') {
    return false
  }
  const compactHint = normalizedHint.replace(/\s+/g, '')
  return entities.some((entity) =>
    [entity.id, entity.displayName, ...entity.aliases].some((candidate) => {
      const normalizedCandidate = normalizeSpokenTerm(candidate)
      return (
        normalizedCandidate === normalizedHint ||
        normalizedCandidate.replace(/\s+/g, '') === compactHint
      )
    }),
  )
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

  constructor(
    config: BridgeConfig,
    store: Pick<SqliteStore, 'getUserContext' | 'upsertUserContext'>,
  ) {
    this.config = config
    this.store = store
  }

  enabledAgentEntities(): MatchableEntity[] {
    return toEntities(
      Object.fromEntries(
        Object.entries(this.config.agents)
          .filter(([, agent]) => agent.enabled)
          .map(([id, agent]) => [
            id,
            { displayName: agent.displayName, aliases: agent.aliases },
          ]),
      ),
    )
  }

  workspaceEntities(): MatchableEntity[] {
    return toEntities(this.config.workspaces)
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
        this.enabledAgentEntities(),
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

    const cleaned = stripLeadingTargetFiller(normalized, matchers)
    const result =
      cleaned === ''
        ? ({ ok: false, errorCode: 'AGENT_NOT_FOUND' } as const)
        : this.resolveCleanedTarget(cleaned, matchers)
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
    const fallback = this.resolveCleanedTarget(singleCleaned, matchers)
    return fallback.ok ? fallback : result
  }

  private resolveCleanedTarget(
    cleaned: string,
    matchers: TargetRoutingMatchers,
  ): TargetResolution {
    // Compound "<agent> <separator> <workspace>" targets.
    let compoundFailure: TargetResolution | null = null
    const compound = matchers.compoundTarget.exec(cleaned)
    if (compound !== null && compound.index > 0) {
      const left = cleaned
        .slice(0, compound.index)
        .trim()
        .replace(matchers.agentQualifierPrefix, '')
        .trim()
      const rawRight = compound[1]?.trim() ?? ''
      const right = rawRight
        .replace(matchers.workspaceQualifierPrefix, '')
        .trim()
      if (left !== '' && right !== '') {
        const agentMatch = matchSpokenEntity(this.enabledAgentEntities(), left)
        const workspaceMatch = matchSpokenEntity(
          this.workspaceEntities(),
          right,
        )
        if (agentMatch.ok && workspaceMatch.ok) {
          return { ok: true, agentHint: left, workspaceHint: right }
        }
        if (!agentMatch.ok) {
          compoundFailure = {
            ok: false,
            errorCode:
              agentMatch.errorCode === 'AMBIGUOUS_MATCH'
                ? 'AMBIGUOUS_MATCH'
                : 'AGENT_NOT_FOUND',
          }
        } else if (!workspaceMatch.ok) {
          compoundFailure = {
            ok: false,
            errorCode:
              workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
                ? 'AMBIGUOUS_MATCH'
                : 'WORKSPACE_NOT_FOUND',
          }
        }
      }
    }

    // Reverse compound "<workspace> <separator> <agent>" targets.
    const reverseCompound = matchers.reverseCompoundTarget.exec(cleaned)
    if (reverseCompound !== null && reverseCompound.index > 0) {
      const left = cleaned
        .slice(0, reverseCompound.index)
        .trim()
        .replace(matchers.workspaceQualifierPrefix, '')
        .trim()
      const rawRight = reverseCompound[1]?.trim() ?? ''
      const right = rawRight.replace(matchers.agentQualifierPrefix, '').trim()
      if (left !== '' && right !== '') {
        const workspaceMatch = matchSpokenEntity(this.workspaceEntities(), left)
        const agentMatch = matchSpokenEntity(this.enabledAgentEntities(), right)
        if (workspaceMatch.ok && agentMatch.ok) {
          return { ok: true, agentHint: right, workspaceHint: left }
        }
        if (compoundFailure === null) {
          if (!workspaceMatch.ok) {
            compoundFailure = {
              ok: false,
              errorCode:
                workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
                  ? 'AMBIGUOUS_MATCH'
                  : 'WORKSPACE_NOT_FOUND',
            }
          } else if (!agentMatch.ok) {
            compoundFailure = {
              ok: false,
              errorCode:
                agentMatch.errorCode === 'AMBIGUOUS_MATCH'
                  ? 'AMBIGUOUS_MATCH'
                  : 'AGENT_NOT_FOUND',
            }
          }
        }
      }
    }

    // Explicit "proyecto/workspace/repo <name>" targets.
    const workspacePrefix = matchers.workspaceTargetPrefix.exec(cleaned)
    if (workspacePrefix !== null) {
      const hint = workspacePrefix[1]?.trim() ?? ''
      if (hint !== '') {
        const match = matchSpokenEntity(this.workspaceEntities(), hint)
        if (!match.ok) {
          return {
            ok: false,
            errorCode:
              match.errorCode === 'AMBIGUOUS_MATCH'
                ? 'AMBIGUOUS_MATCH'
                : 'WORKSPACE_NOT_FOUND',
          }
        }
        return { ok: true, workspaceHint: hint }
      }
    }

    // Explicit "agente/agent <name>" targets.
    const agentPrefix = matchers.agentTargetPrefix.exec(cleaned)
    if (agentPrefix !== null) {
      const hint = agentPrefix[1]?.trim() ?? ''
      if (hint !== '') {
        const match = matchSpokenEntity(this.enabledAgentEntities(), hint)
        if (!match.ok) {
          return {
            ok: false,
            errorCode:
              match.errorCode === 'AMBIGUOUS_MATCH'
                ? 'AMBIGUOUS_MATCH'
                : 'AGENT_NOT_FOUND',
          }
        }
        return { ok: true, agentHint: hint }
      }
    }

    // Unqualified target: prefer a positive exact hit on one side over fuzzy
    // matches on both agents and workspaces.
    const agentEntities = this.enabledAgentEntities()
    const workspaceEntities = this.workspaceEntities()
    const agentExact = isExactOrCompactEntityMatch(agentEntities, cleaned)
    const workspaceExact = isExactOrCompactEntityMatch(
      workspaceEntities,
      cleaned,
    )
    if (agentExact || workspaceExact) {
      if (agentExact && workspaceExact) {
        return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
      }
      return agentExact
        ? { ok: true, agentHint: cleaned }
        : { ok: true, workspaceHint: cleaned }
    }

    const agentMatch = matchSpokenEntity(agentEntities, cleaned)
    const workspaceMatch = matchSpokenEntity(workspaceEntities, cleaned)
    if (agentMatch.ok && !workspaceMatch.ok) {
      return workspaceMatch.errorCode === 'AMBIGUOUS_MATCH'
        ? { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
        : { ok: true, agentHint: cleaned }
    }
    if (workspaceMatch.ok && !agentMatch.ok) {
      return agentMatch.errorCode === 'AMBIGUOUS_MATCH'
        ? { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
        : { ok: true, workspaceHint: cleaned }
    }
    if (agentMatch.ok && workspaceMatch.ok) {
      return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
    }
    if (
      (!agentMatch.ok && agentMatch.errorCode === 'AMBIGUOUS_MATCH') ||
      (!workspaceMatch.ok && workspaceMatch.errorCode === 'AMBIGUOUS_MATCH')
    ) {
      return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
    }
    return compoundFailure ?? { ok: false, errorCode: 'AGENT_NOT_FOUND' }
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
    enabledAgents: MatchableEntity[],
  ):
    | { ok: true; agentId: string }
    | { ok: false; errorCode: 'AGENT_NOT_FOUND' | 'AMBIGUOUS_MATCH' } {
    const match = matchSpokenEntity(enabledAgents, hint)
    if (!match.ok) {
      return {
        ok: false,
        errorCode:
          match.errorCode === 'AMBIGUOUS_MATCH'
            ? 'AMBIGUOUS_MATCH'
            : 'AGENT_NOT_FOUND',
      }
    }
    return { ok: true, agentId: match.id }
  }

  private resolveStickyAgent(
    workspaceId: string | null,
    context: UserContextRecord | null,
  ):
    | { ok: true; agentId: string }
    | { ok: false; errorCode: 'AGENT_NOT_SPECIFIED' } {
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

    const enabledAgents = this.enabledAgentEntities()
    if (enabledAgents.length === 1) {
      return { ok: true, agentId: enabledAgents[0]!.id }
    }

    return { ok: false, errorCode: 'AGENT_NOT_SPECIFIED' }
  }

  private resolveWorkspace(
    workspaceHint: string | undefined,
    context: UserContextRecord | null,
  ):
    | { ok: true; workspaceId: string | null }
    | { ok: false; errorCode: 'WORKSPACE_NOT_FOUND' | 'AMBIGUOUS_MATCH' } {
    const hint = normalizedHint(workspaceHint)

    if (hint !== undefined) {
      const match = matchSpokenEntity(this.workspaceEntities(), hint)
      if (!match.ok) {
        return {
          ok: false,
          errorCode:
            match.errorCode === 'AMBIGUOUS_MATCH'
              ? 'AMBIGUOUS_MATCH'
              : 'WORKSPACE_NOT_FOUND',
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
