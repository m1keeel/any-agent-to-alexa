export type SecurityMode = 'read-only' | 'confirm-write' | 'auto'

export interface AgentCapabilities {
  streaming: boolean
  resumeSession: boolean
  cancel: boolean
  readOnlyFlag: boolean
  approvalGate: boolean
}

export interface RunInput {
  runId: string
  prompt: string
  cwd?: string
  externalSessionId?: string
  securityMode: SecurityMode
  timeoutMs?: number
}

export type ProgressTargetKind = 'file' | 'command' | 'host'

export type NormalizedEvent =
  | { type: 'session_bound'; externalSessionId: string }
  | {
      type: 'progress'
      summary: string
      toolName?: string
      target?: string
      targetKind?: ProgressTargetKind
      isUpdate?: boolean
    }
  | { type: 'needs_approval'; approvalId: string; summary: string }
  | { type: 'completed'; rawText: string; spokenSummary?: string }
  | { type: 'error'; code: string; message: string; recoverable: boolean }

export interface RunHandle {
  cancel(): Promise<void>
  respondApproval?(approvalId: string, approved: boolean): Promise<void>
}

export interface HealthcheckResult {
  ok: boolean
  detail?: string
}

export interface AgentDriver {
  readonly kind: string
  readonly capabilities: AgentCapabilities
  healthcheck(config: Record<string, unknown>): Promise<HealthcheckResult>
  startRun(
    input: RunInput,
    config: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle>
  disposeSession?(externalSessionId: string): Promise<void>
  shutdown?(): Promise<void>
}

/**
 * Narrow port implemented by `@any-agent-alexa/drivers`' `DriverRegistry`.
 * Keeping it in `core` preserves the strict dependency DAG.
 */
export interface DriverRegistryPort {
  getDriver(
    kind: string,
    config?: Record<string, unknown>,
  ): AgentDriver | undefined
  disposeSession?(externalSessionId: string): Promise<void>
  shutdown?(): Promise<void>
}

import type { SupportedLocale } from '../voice/locales-manifest.js'
import type { RescuedCommand } from '../router/command-rescue.js'

export type { RescuedCommand, SupportedLocale }

export interface AskBridgeInput {
  userId: string
  locale: string
  query: string
  agentHint?: string
  workspaceHint?: string
  /** ASK `context.System.device.deviceId` for the requesting Echo. */
  deviceId?: string
  /**
   * Optional callback invoked by JobManager when the job enters "running" or
   * emits its first progress event during the synchronous wait window. Used by
   * alexa-skill to trigger an optional Alexa Progressive Response directive.
   */
  onProgress?: (info: {
    jobId: string
    agentDisplayName: string
    speechText: string
  }) => void
}

export type AskOutcome =
  | 'completed'
  | 'pending'
  | 'needs_approval'
  | 'already_running'
  | 'rejected'
  | 'error'

export interface AskBridgeResult {
  outcome: AskOutcome
  jobId?: string
  approvalId?: string
  agentId?: string
  agentDisplayName?: string
  workspaceId?: string
  workspaceDisplayName?: string
  speechText: string
  errorCode?: string
}

export interface ConfirmPinInput {
  userId: string
  locale: string
  pin: string
  /** ASK `context.System.device.deviceId` for the requesting Echo. */
  deviceId?: string
}

export type ConfirmPinOutcome =
  | 'completed'
  | 'pending'
  | 'needs_approval'
  | 'invalid_pin'
  | 'locked_out'
  | 'no_pending_approval'
  | 'expired'
  | 'error'

export interface ConfirmPinResult {
  outcome: ConfirmPinOutcome
  jobId?: string
  approvalId?: string
  remainingAttempts?: number
  speechText: string
  errorCode?: string
}

export interface ResolveApprovalResult {
  found: boolean
  resolved: boolean
  approval?: PendingApprovalRecord
  job?: JobRecord | null
}

export interface SwitchContextInput {
  userId: string
  locale: string
  agentHint?: string
  workspaceHint?: string
  /**
   * Free-form target captured by `SwitchContextIntent`'s single
   * `AMAZON.SearchQuery` slot (e.g., "Claude", "proyecto backend", "lab",
   * "Claude en lab").
   */
  targetHint?: string
}

export interface SwitchContextResult {
  ok: boolean
  agentId?: string
  agentDisplayName?: string
  workspaceId?: string
  workspaceDisplayName?: string
  hasExistingSession?: boolean
  speechText: string
  errorCode?: string
  hintKind?: 'agent' | 'workspace' | 'any'
}

export interface SwitchOptionItem {
  id: string
  displayName: string
  aliases: string[]
}

export interface SwitchOptionsSnapshot {
  activeAgentId?: string
  activeWorkspaceId?: string | null
  agents: SwitchOptionItem[]
  workspaces: SwitchOptionItem[]
}

export interface JobStatusResult {
  found: boolean
  jobId?: string
  status?: JobStatus
  agentDisplayName?: string
  progressSummary?: string
  speechText: string
}

export interface ActiveContextResult {
  agentId?: string
  agentDisplayName?: string
  workspaceId?: string
  workspaceDisplayName?: string
}

export interface WaitStatusInput {
  userId: string
  locale: string
  jobId?: string
  /** Optional wait budget; defaults to `config.alexa.syncBudgetMs`. */
  waitBudgetMs?: number
  onProgress?: AskBridgeInput['onProgress']
}

export interface JobCancelResult {
  cancelled: boolean
  jobId?: string
  speechText: string
}

/**
 * Result of extracting an agent name from the start of a voice transcript.
 * `agentHint` is present only when the leading words confidently match a
 * configured agent; `prompt` never contains the consumed agent name.
 */
export interface AgentHintParseResult {
  agentHint?: string
  prompt: string
}

export interface ConversationResetResult {
  sessionsCleared: number
  lastJobCleared: boolean
}

export interface BridgeGateway {
  ask(input: AskBridgeInput): Promise<AskBridgeResult>
  confirmPin(input: ConfirmPinInput): Promise<ConfirmPinResult>
  /**
   * Optional in-process mirror of the loopback approval API for embedders.
   */
  resolveApproval?(
    approvalId: string,
    approved: boolean,
  ): Promise<ResolveApprovalResult>
  listApprovals?(options?: {
    status?: ApprovalStatus
    limit?: number
  }): PendingApprovalRecord[]
  switchContext(input: SwitchContextInput): Promise<SwitchContextResult>
  getStatus(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobStatusResult>
  getResult(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobStatusResult>
  waitForStatus(input: WaitStatusInput): Promise<JobStatusResult>
  cancel(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobCancelResult>
  /**
   * Extracts an optional agent name from the beginning of a raw voice
   * transcript and returns the cleaned prompt for the agent.
   */
  parseAgentPrompt(transcript: string, locale?: string): AgentHintParseResult
  /**
   * Called on `LaunchRequest`. Clears the user's agent sessions when
   * `sessions.resetOnLaunch` is enabled, preserving `lastJobId` and never
   * clearing sessions while a job is active or awaiting approval. Records
   * the observed Echo `deviceId` when provided.
   */
  startConversation(
    userId: string,
    deviceId?: string,
  ): Promise<ConversationResetResult>
  /**
   * Called on `NewConversationIntent`. Clears the user's agent sessions and
   * `lastJobId` without deleting jobs or stored results.
   */
  newConversation(userId: string): Promise<ConversationResetResult>
  getActiveContext(userId: string): Promise<ActiveContextResult>
  clearAgentSession(
    userId: string,
    agentId: string,
    workspaceId?: string | null,
  ): Promise<{ cleared: boolean }>
  detachFromVoice?(userId: string, jobId?: string): Promise<void>
  endVoiceSession?(userId: string, deviceId?: string): Promise<void> | void
  listSwitchOptions?(userId: string): Promise<SwitchOptionsSnapshot>
  classifyAskCommand?(input: {
    userId: string
    locale: string
    query: string
  }): Promise<RescuedCommand | null>
}

export type JobStatus =
  'queued' | 'running' | 'needs_approval' | 'completed' | 'failed' | 'cancelled'

export interface JobRecord {
  id: string
  userId: string
  agentId: string
  workspaceId: string | null
  externalSessionId: string | null
  deviceId: string | null
  locale: string | null
  prompt: string
  securityMode: SecurityMode
  status: JobStatus
  progressSummary: string | null
  lastToolName: string | null
  lastProgressTarget?: string | null
  lastProgressTargetKind?: ProgressTargetKind | null
  toolCallCount: number
  rawResult: string | null
  spokenResult: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface UserContextRecord {
  userId: string
  activeAgentId: string | null
  activeWorkspaceId: string | null
  lastJobId: string | null
  lastDeviceId: string | null
  updatedAt: string
}

export interface SessionRecord {
  userId: string
  agentId: string
  workspaceId: string
  externalSessionId: string
  updatedAt: string
}

export interface PendingApprovalRecord {
  id: string
  jobId: string
  userId: string
  agentId: string
  workspaceId: string | null
  kind: ApprovalKind
  /** Driver-emitted approvalId for mid-run approvals; null for pre-flight. */
  driverApprovalId: string | null
  summary: string
  status: ApprovalStatus
  expiresAt: string
  createdAt: string
  resolvedAt: string | null
}

export type ApprovalKind = 'preflight' | 'midrun'
export type ApprovalStatus =
  'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

export interface AuditLogInput {
  userId: string
  intentName: string
  agentId?: string | null
  workspaceId?: string | null
  jobId?: string | null
  action: string
  securityMode?: SecurityMode | null
  outcome: string
  detail?: string | null
}
