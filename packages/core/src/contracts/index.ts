/**
 * Normalized domain and driver contracts shared across the bridge.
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

export type SupportedLocale = "es-ES" | "es-MX" | "es-US" | "en-US";

export interface AskBridgeInput {
  userId: string;
  locale: string;
  query: string;
  agentHint?: string;
  workspaceHint?: string;
  /**
   * Optional callback invoked by JobManager when the job enters "running" or
   * emits its first progress event during the synchronous wait window. Used by
   * alexa-skill to trigger an optional Alexa Progressive Response directive.
   */
  onProgress?: (info: {
    jobId: string;
    agentDisplayName: string;
    speechText: string;
  }) => void;
}

export type AskOutcome =
  | "completed"
  | "pending"
  | "needs_approval"
  | "already_running"
  | "rejected"
  | "error";

export interface AskBridgeResult {
  outcome: AskOutcome;
  jobId?: string;
  approvalId?: string;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface ConfirmPinInput {
  userId: string;
  locale: string;
  pin: string;
}

export type ConfirmPinOutcome =
  | "completed"
  | "pending"
  | "needs_approval"
  | "invalid_pin"
  | "locked_out"
  | "no_pending_approval"
  | "expired"
  | "error";

export interface ConfirmPinResult {
  outcome: ConfirmPinOutcome;
  jobId?: string;
  approvalId?: string;
  remainingAttempts?: number;
  speechText: string;
  errorCode?: string;
}

export interface ResolveApprovalResult {
  found: boolean;
  resolved: boolean;
  approval?: PendingApprovalRecord;
  job?: JobRecord | null;
}

export interface SwitchContextInput {
  userId: string;
  locale: string;
  agentHint?: string;
  workspaceHint?: string;
  /**
   * Free-form target captured by `SwitchContextIntent`'s single
   * `AMAZON.SearchQuery` slot (e.g., "Claude", "proyecto backend", "lab",
   * "Claude en lab").
   */
  targetHint?: string;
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
  confirmPin(input: ConfirmPinInput): Promise<ConfirmPinResult>;
  /**
   * Optional loopback-admin surface. Implementations that expose approvals
   * through HTTP may also expose them in-process.
   */
  resolveApproval?(
    approvalId: string,
    approved: boolean
  ): Promise<ResolveApprovalResult>;
  listApprovals?(options?: {
    status?: ApprovalStatus;
    limit?: number;
  }): PendingApprovalRecord[];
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
   * `sessions.resetOnLaunch` is enabled, preserving `lastJobId` and never
   * clearing sessions while a job is active or awaiting approval.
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
  /** Number of tool progress events observed for this job (default 0). */
  toolCallCount: number;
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
  agentId: string;
  workspaceId: string | null;
  kind: ApprovalKind;
  /** Driver-emitted approvalId for mid-run approvals; null for pre-flight. */
  driverApprovalId: string | null;
  summary: string;
  status: ApprovalStatus;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export type ApprovalKind = "preflight" | "midrun";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";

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
