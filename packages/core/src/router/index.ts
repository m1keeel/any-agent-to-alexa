import type { BridgeConfig } from '../config/index.js'
import type { UserContextRecord } from '../contracts/index.js'
import type { SqliteStore } from '../storage/index.js'
import {
  matchSpokenEntity,
  normalizeSpokenTerm,
  type MatchableEntity,
} from './matching.js'

export interface ResolveRouterInput {
  userId: string
  agentHint?: string
  workspaceHint?: string
  targetHint?: string
}

type TargetResolution =
  | { ok: true; agentHint?: string; workspaceHint?: string }
  | {
      ok: false
      errorCode: 'AGENT_NOT_FOUND' | 'WORKSPACE_NOT_FOUND' | 'AMBIGUOUS_MATCH'
    }

export type RouterResolution =
  | { ok: true; agentId: string; workspaceId: string | null }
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

const LEADING_TARGET_FILLER = /^(?:(?:a|al|to|the|el|la|con|en|on|in)\s+)+/iu
const SINGLE_LEADING_TARGET_FILLER = /^(?:a|al|to|con|en|on|in)\s+/iu
const COMPOUND_TARGET_PATTERN =
  /(?:^|\s)(?:en el proyecto|en proyecto|en el workspace|en|in project|in the project|in workspace|in|on project|on)\s+(.+)$/iu
const WORKSPACE_TARGET_PREFIX =
  /^(?:(?:el|al|the)\s+)?(?:proyecto|project|workspace|repositorio|repo)\s+(.+)$/iu
const AGENT_TARGET_PREFIX = /^(?:(?:el|al|the)\s+)?(?:agente|agent)\s+(.+)$/iu
const WORKSPACE_QUALIFIER_PREFIX =
  /^(?:(?:el|al|the)\s+)?(?:proyecto|project|workspace|repositorio|repo)\s+/iu

function stripLeadingTargetFiller(value: string): string {
  return value.replace(LEADING_TARGET_FILLER, '').trim()
}

function stripSingleLeadingTargetFiller(value: string): string {
  return value.replace(SINGLE_LEADING_TARGET_FILLER, '').trim()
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
      ? this.resolveTargetHints(input.targetHint)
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

    const agent = this.resolveAgent(agentHint, workspace.workspaceId, context)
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
  private resolveTargetHints(targetHint: string | undefined): TargetResolution {
    const normalized = normalizedHint(targetHint)
    if (normalized === undefined) {
      return { ok: true }
    }

    const cleaned = stripLeadingTargetFiller(normalized)
    const result =
      cleaned === ''
        ? ({ ok: false, errorCode: 'AGENT_NOT_FOUND' } as const)
        : this.resolveCleanedTarget(cleaned)
    if (
      result.ok ||
      (result.errorCode !== 'AGENT_NOT_FOUND' &&
        result.errorCode !== 'WORKSPACE_NOT_FOUND')
    ) {
      return result
    }

    // A multi-token filler strip can consume a real short name ("la", "in box").
    // Retry with one leading preposition before failing.
    const singleCleaned = stripSingleLeadingTargetFiller(normalized)
    if (singleCleaned === '' || singleCleaned === cleaned) {
      return result
    }
    const fallback = this.resolveCleanedTarget(singleCleaned)
    return fallback.ok ? fallback : result
  }

  private resolveCleanedTarget(cleaned: string): TargetResolution {
    // Compound "<agent> en/in/on <workspace>" targets.
    let compoundFailure: TargetResolution | null = null
    const compound = COMPOUND_TARGET_PATTERN.exec(cleaned)
    if (compound !== null && compound.index > 0) {
      const left = cleaned.slice(0, compound.index).trim()
      const rawRight = compound[1]?.trim() ?? ''
      const right = rawRight.replace(WORKSPACE_QUALIFIER_PREFIX, '').trim()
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

    // Explicit "proyecto/workspace/repo <name>" targets.
    const workspacePrefix = WORKSPACE_TARGET_PREFIX.exec(cleaned)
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
    const agentPrefix = AGENT_TARGET_PREFIX.exec(cleaned)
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

  private resolveAgent(
    agentHint: string | undefined,
    workspaceId: string | null,
    context: UserContextRecord | null,
  ):
    | { ok: true; agentId: string }
    | {
        ok: false
        errorCode: 'AGENT_NOT_FOUND' | 'AMBIGUOUS_MATCH' | 'AGENT_NOT_SPECIFIED'
      } {
    const hint = normalizedHint(agentHint)
    const enabledAgents = this.enabledAgentEntities()

    if (hint !== undefined) {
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

    const isEnabled = (agentId: string | null | undefined): agentId is string =>
      agentId !== null &&
      agentId !== undefined &&
      this.config.agents[agentId]?.enabled === true

    if (isEnabled(context?.activeAgentId)) {
      return { ok: true, agentId: context.activeAgentId }
    }

    if (workspaceId !== null) {
      const workspaceDefault =
        this.config.workspaces[workspaceId]?.defaultAgentId
      if (isEnabled(workspaceDefault)) {
        return { ok: true, agentId: workspaceDefault }
      }
    }

    if (isEnabled(this.config.defaults.agentId)) {
      return { ok: true, agentId: this.config.defaults.agentId }
    }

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
