import type { BridgeConfig } from "../config/index.js";
import type { UserContextRecord } from "../contracts/index.js";
import type { SqliteStore } from "../storage/index.js";
import { matchSpokenEntity, type MatchableEntity } from "./matching.js";

export interface ResolveRouterInput {
  userId: string;
  agentHint?: string;
  workspaceHint?: string;
}

export type RouterResolution =
  | { ok: true; agentId: string; workspaceId: string | null }
  | {
      ok: false;
      errorCode:
        | "AGENT_NOT_FOUND"
        | "WORKSPACE_NOT_FOUND"
        | "AMBIGUOUS_MATCH"
        | "AGENT_NOT_SPECIFIED";
    };

function normalizedHint(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function toEntities(
  entries: Record<string, { displayName: string; aliases: string[] }>
): MatchableEntity[] {
  return Object.entries(entries).map(([id, entry]) => ({
    id,
    displayName: entry.displayName,
    aliases: entry.aliases,
  }));
}

/**
 * Resolves spoken agent and workspace names using exact, compact and fuzzy
 * matching, then falls back to active context/defaults only when the user did
 * not explicitly name a target.
 */
export class AgentWorkspaceResolver {
  private readonly config: BridgeConfig;
  private readonly store: Pick<SqliteStore, "getUserContext" | "upsertUserContext">;

  constructor(
    config: BridgeConfig,
    store: Pick<SqliteStore, "getUserContext" | "upsertUserContext">
  ) {
    this.config = config;
    this.store = store;
  }

  enabledAgentEntities(): MatchableEntity[] {
    return toEntities(
      Object.fromEntries(
        Object.entries(this.config.agents)
          .filter(([, agent]) => agent.enabled)
          .map(([id, agent]) => [
            id,
            { displayName: agent.displayName, aliases: agent.aliases },
          ])
      )
    );
  }

  workspaceEntities(): MatchableEntity[] {
    return toEntities(this.config.workspaces);
  }

  resolve(input: ResolveRouterInput): RouterResolution {
    const context = this.store.getUserContext(input.userId);
    const workspace = this.resolveWorkspace(input.workspaceHint, context);
    if (!workspace.ok) {
      return workspace;
    }

    const agent = this.resolveAgent(input.agentHint, workspace.workspaceId, context);
    if (!agent.ok) {
      return agent;
    }

    return { ok: true, agentId: agent.agentId, workspaceId: workspace.workspaceId };
  }

  resolveAndPersist(input: ResolveRouterInput): RouterResolution {
    const result = this.resolve(input);
    if (result.ok) {
      this.persistContext(input.userId, result.agentId, result.workspaceId);
    }
    return result;
  }

  persistContext(userId: string, agentId: string, workspaceId: string | null): void {
    this.store.upsertUserContext(userId, {
      activeAgentId: agentId,
      activeWorkspaceId: workspaceId,
    });
  }

  private resolveAgent(
    agentHint: string | undefined,
    workspaceId: string | null,
    context: UserContextRecord | null
  ):
    | { ok: true; agentId: string }
    | { ok: false; errorCode: "AGENT_NOT_FOUND" | "AMBIGUOUS_MATCH" | "AGENT_NOT_SPECIFIED" } {
    const hint = normalizedHint(agentHint);
    const enabledAgents = this.enabledAgentEntities();

    if (hint !== undefined) {
      const match = matchSpokenEntity(enabledAgents, hint);
      if (!match.ok) {
        return {
          ok: false,
          errorCode: match.errorCode === "AMBIGUOUS_MATCH" ? "AMBIGUOUS_MATCH" : "AGENT_NOT_FOUND",
        };
      }
      return { ok: true, agentId: match.id };
    }

    const isEnabled = (agentId: string | null | undefined): agentId is string =>
      agentId !== null && agentId !== undefined && this.config.agents[agentId]?.enabled === true;

    if (isEnabled(context?.activeAgentId)) {
      return { ok: true, agentId: context.activeAgentId };
    }

    if (workspaceId !== null) {
      const workspaceDefault = this.config.workspaces[workspaceId]?.defaultAgentId;
      if (isEnabled(workspaceDefault)) {
        return { ok: true, agentId: workspaceDefault };
      }
    }

    if (isEnabled(this.config.defaults.agentId)) {
      return { ok: true, agentId: this.config.defaults.agentId };
    }

    if (enabledAgents.length === 1) {
      return { ok: true, agentId: enabledAgents[0]!.id };
    }

    return { ok: false, errorCode: "AGENT_NOT_SPECIFIED" };
  }

  private resolveWorkspace(
    workspaceHint: string | undefined,
    context: UserContextRecord | null
  ):
    | { ok: true; workspaceId: string | null }
    | { ok: false; errorCode: "WORKSPACE_NOT_FOUND" | "AMBIGUOUS_MATCH" } {
    const hint = normalizedHint(workspaceHint);

    if (hint !== undefined) {
      const match = matchSpokenEntity(this.workspaceEntities(), hint);
      if (!match.ok) {
        return {
          ok: false,
          errorCode: match.errorCode === "AMBIGUOUS_MATCH" ? "AMBIGUOUS_MATCH" : "WORKSPACE_NOT_FOUND",
        };
      }
      return { ok: true, workspaceId: match.id };
    }

    if (
      context?.activeWorkspaceId !== null &&
      context?.activeWorkspaceId !== undefined &&
      context.activeWorkspaceId in this.config.workspaces
    ) {
      return { ok: true, workspaceId: context.activeWorkspaceId };
    }

    if (
      this.config.defaults.workspaceId !== undefined &&
      this.config.defaults.workspaceId in this.config.workspaces
    ) {
      return { ok: true, workspaceId: this.config.defaults.workspaceId };
    }

    return { ok: true, workspaceId: null };
  }
}
