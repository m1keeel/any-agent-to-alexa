/**
 * Normalized domain and driver contracts shared across the bridge.
 *
 * These types mirror `docs/SPEC-phase1.md` §3.1 exactly and are the only
 * coupling point between `core`, `drivers` and `alexa-skill`.
 */

export type SecurityMode = "read-only" | "confirm-write" | "auto";

export interface AgentCapabilities {
  streaming: boolean;
  resumeSession: boolean;
  cancel: boolean;
  readOnlyFlag: boolean;
  approvalGate: boolean;
}

export interface RunInput {
  runId: string;
  prompt: string;
  cwd?: string;
  externalSessionId?: string;
  securityMode: SecurityMode;
  timeoutMs?: number;
}

export type NormalizedEvent =
  | { type: "session_bound"; externalSessionId: string }
  | { type: "progress"; summary: string; toolName?: string }
  | { type: "needs_approval"; approvalId: string; summary: string }
  | { type: "completed"; rawText: string; spokenSummary?: string }
  | { type: "error"; code: string; message: string; recoverable: boolean };

export interface RunHandle {
  cancel(): Promise<void>;
  respondApproval?(approvalId: string, approved: boolean): Promise<void>;
}

export interface HealthcheckResult {
  ok: boolean;
  detail?: string;
}

export interface AgentDriver {
  readonly kind: string;
  readonly capabilities: AgentCapabilities;
  healthcheck(config: Record<string, unknown>): Promise<HealthcheckResult>;
  startRun(
    input: RunInput,
    config: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void
  ): Promise<RunHandle>;
}

/**
 * Narrow port implemented by `@any-agent-alexa/drivers`' `DriverRegistry`.
 * Keeping it in `core` preserves the strict dependency DAG.
 */
export interface DriverRegistryPort {
  getDriver(kind: string, config?: Record<string, unknown>): AgentDriver | undefined;
}

export type SupportedLocale = "es-ES" | "es-MX" | "en-US";

export interface AskBridgeInput {
  userId: string;
  locale: string;
  query: string;
  agentHint?: string;
  workspaceHint?: string;
}

export interface AskBridgeResult {
  outcome: "completed" | "pending" | "already_running" | "rejected" | "error";
  jobId?: string;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface SwitchContextInput {
  userId: string;
  locale: string;
  agentHint?: string;
  workspaceHint?: string;
}

export interface SwitchContextResult {
  ok: boolean;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface JobStatusResult {
  found: boolean;
  jobId?: string;
  status?: JobStatus;
  agentDisplayName?: string;
  progressSummary?: string;
  speechText: string;
}

export interface JobCancelResult {
  cancelled: boolean;
  jobId?: string;
  speechText: string;
}

/**
 * Result of extracting an agent name from the start of a voice transcript.
 * `agentHint` is present only when the leading words confidently match a
 * configured agent; `prompt` never contains the consumed agent name.
 */
export interface AgentHintParseResult {
  agentHint?: string;
  prompt: string;
}

/** Outcome of clearing conversation state for one Alexa user. */
export interface ConversationResetResult {
  sessionsCleared: number;
  lastJobCleared: boolean;
}

export interface BridgeGateway {
  ask(input: AskBridgeInput): Promise<AskBridgeResult>;
  switchContext(input: SwitchContextInput): Promise<SwitchContextResult>;
  getStatus(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  getResult(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  cancel(userId: string, locale: string, jobId?: string): Promise<JobCancelResult>;
  /**
   * Extracts an optional agent name from the beginning of a raw voice
   * transcript and returns the cleaned prompt for the agent.
   */
  parseAgentPrompt(transcript: string): AgentHintParseResult;
  /**
   * Called on `LaunchRequest`. Clears the user's agent sessions when
   * `sessions.resetOnLaunch` is enabled, preserving `lastJobId`.
   */
  startConversation(userId: string): Promise<ConversationResetResult>;
  /**
   * Called on `NewConversationIntent`. Clears the user's agent sessions and
   * `lastJobId` without deleting jobs or stored results.
   */
  newConversation(userId: string): Promise<ConversationResetResult>;
}

export type JobStatus =
  | "queued"
  | "running"
  | "needs_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface JobRecord {
  id: string;
  userId: string;
  agentId: string;
  workspaceId: string | null;
  externalSessionId: string | null;
  prompt: string;
  securityMode: SecurityMode;
  status: JobStatus;
  progressSummary: string | null;
  lastToolName: string | null;
  rawResult: string | null;
  spokenResult: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface UserContextRecord {
  userId: string;
  activeAgentId: string | null;
  activeWorkspaceId: string | null;
  lastJobId: string | null;
  updatedAt: string;
}

export interface SessionRecord {
  userId: string;
  agentId: string;
  workspaceId: string;
  externalSessionId: string;
  updatedAt: string;
}

export interface PendingApprovalRecord {
  id: string;
  jobId: string;
  userId: string;
  summary: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AuditLogInput {
  userId: string;
  intentName: string;
  agentId?: string | null;
  workspaceId?: string | null;
  jobId?: string | null;
  action: string;
  securityMode?: SecurityMode | null;
  outcome: string;
  detail?: string | null;
}
