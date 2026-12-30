import { randomUUID } from 'node:crypto'
import type { BridgeConfig } from '../config/index.js'
import type {
  ActiveContextResult,
  AgentDriver,
  AgentHintParseResult,
  ApprovalStatus,
  AskBridgeInput,
  AskBridgeResult,
  BridgeGateway,
  ConfirmPinInput,
  ConfirmPinResult,
  ConversationResetResult,
  DriverRegistryPort,
  JobCancelResult,
  JobRecord,
  JobStatus,
  JobStatusResult,
  NormalizedEvent,
  PendingApprovalRecord,
  ProgressTargetKind,
  ResolveApprovalResult,
  RunHandle,
  RunInput,
  SecurityMode,
  SwitchContextInput,
  SwitchContextResult,
  SwitchOptionsSnapshot,
  WaitStatusInput,
} from '../contracts/index.js'
import type { RescuedCommand } from '../router/command-rescue.js'
import { DriverError } from '../errors.js'
import type {
  NotificationDispatchInput,
  NotificationDispatchOptions,
  NotificationDispatcher,
} from '../outbound/dispatcher.js'
import type {
  NotificationChannel,
  NotificationEvent,
  NotificationEventType,
} from '../outbound/contracts.js'
import { PolicyEngine, suggestWritableWorkspace } from '../policy/index.js'
import type { AgentWorkspaceResolver } from '../router/index.js'
import { extractAgentHint } from '../router/agent-hint.js'
import { classifyRescuedCommand } from '../router/command-rescue.js'
import type { SqliteStore } from '../storage/index.js'
import { VoiceFormatter } from '../voice/index.js'
import {
  classifyToolCategory,
  formatToolProgressSpeech,
  sanitizeProgressSummary,
  sanitizeProgressTarget,
  type ToolCategory,
} from '../voice/tool-progress.js'
import { dialogMessage, message, type MessageKey } from '../voice/messages.js'

export interface JobManagerOptions {
  config: BridgeConfig
  store: SqliteStore
  resolver: AgentWorkspaceResolver
  registry: DriverRegistryPort
  policy?: PolicyEngine
  voiceFormatter?: VoiceFormatter
  /** Outbound notifications for asynchronous job lifecycle events. */
  notifications?: NotificationDispatcher
}

type ProgressListener = NonNullable<AskBridgeInput['onProgress']>

interface ActiveRun {
  handle: RunHandle | null
  cancelRequested: boolean
  timer: NodeJS.Timeout
  waiters: Set<() => void>
  progressListeners: Set<ProgressListener>
  /** True once the Alexa turn returned a pending acknowledgement. */
  notifyOnTerminal: boolean
  /** True while the Alexa session that received the pending ack is open. */
  voiceSessionActive: boolean
  /** Last Wait-on-Check poll timestamp for active-voice suppression. */
  lastVoicePollAt: number | null
  /** True after the user explicitly stopped waiting for this job. */
  detachedFromVoice: boolean
  userId: string
  deviceId: string | null
  /** Clears the timeout and settles the run; safe to call twice. */
  finalize: () => void
}

interface DeferredTerminalNotification {
  userId: string
  deviceId: string | null
  event: NotificationEvent
  options: NotificationDispatchOptions
  timer: NodeJS.Timeout
}

export const VOICE_POLL_GRACE_MS = 20_000

function withSentence(prefix: string, suffix: string): string {
  const trimmedPrefix = prefix.trim()
  if (trimmedPrefix === '') {
    return suffix
  }
  return /[.!?]$/.test(trimmedPrefix)
    ? `${trimmedPrefix} ${suffix}`
    : `${trimmedPrefix}. ${suffix}`
}

export function formatSwitchFailureDetail(
  errorCode: string,
  input: Pick<SwitchContextInput, 'agentHint' | 'workspaceHint' | 'targetHint'>,
): string {
  const hints = [input.agentHint, input.workspaceHint, input.targetHint]
    .map((hint) => (hint ?? '').replace(/\s+/gu, ' ').trim())
    .filter((hint) => hint !== '')
  if (hints.length === 0) {
    return errorCode.slice(0, 200)
  }
  return `${errorCode}: ${hints.join(' ')}`.slice(0, 200)
}

type WaitOutcome = 'woke' | 'timeout'

function nowIso(): string {
  return new Date().toISOString()
}

function errorSpeech(locale: string, code: string): string {
  switch (code) {
    case 'AGENT_NOT_FOUND':
      return message(locale, 'agentNotFound')
    case 'WORKSPACE_NOT_FOUND':
      return message(locale, 'workspaceNotFound')
    case 'AMBIGUOUS_MATCH':
      return message(locale, 'ambiguous')
    case 'AGENT_NOT_SPECIFIED':
      return message(locale, 'agentNotSpecified', {
        agent: message(locale, 'genericAgent'),
      })
    case 'DRIVER_NOT_FOUND':
      return message(locale, 'driverNotFound')
    case 'DRIVER_START_FAILED':
      return message(locale, 'driverStartFailed')
    case 'JOB_TIMEOUT':
      return message(locale, 'jobTimeout')
    case 'OPENCODE_VERSION_UNSUPPORTED':
      return message(locale, 'opencodeVersionUnsupported')
    case 'OPENCODE_VERSION_MISMATCH':
      return message(locale, 'opencodeVersionMismatch')
    case 'OPENCODE_TRANSPORT_MISMATCH':
      return message(locale, 'opencodeTransportMismatch')
    case 'OPENCODE_BINARY_NOT_FOUND':
      return message(locale, 'opencodeBinaryNotFound')
    case 'OPENCODE_HTTP_AUTH_FAILED':
      return message(locale, 'opencodeHttpAuthFailed')
    case 'OPENCODE_PROVIDER_LIMIT':
      return message(locale, 'opencodeProviderLimit')
    case 'OPENCODE_FREE_MODEL_REFUSED':
      return message(locale, 'opencodeFreeModelRefused')
    case 'PIN_NOT_CONFIGURED':
      return message(locale, 'pinNotConfigured')
    case 'PIN_INVALID':
      return message(locale, 'pinInvalid', { remaining: '0' })
    case 'PIN_LOCKED_OUT':
      return message(locale, 'pinLockedOut')
    case 'APPROVAL_EXPIRED':
      return message(locale, 'approvalExpired')
    case 'APPROVAL_REJECTED':
      return message(locale, 'approvalRejected')
    case 'READ_ONLY_WRITE_DENIED':
      return message(locale, 'readOnlyWriteDenied')
    case 'DRIVER_CONFIG_INVALID':
      return message(locale, 'driverStartFailed')
    case 'HERMES_BINARY_NOT_FOUND':
      return message(locale, 'hermesBinaryNotFound')
    case 'HERMES_VERSION_UNSUPPORTED':
      return message(locale, 'hermesVersionUnsupported')
    case 'HERMES_NO_PROVIDER':
      return message(locale, 'hermesNoProvider')
    case 'ANTIGRAVITY_BINARY_NOT_FOUND':
      return message(locale, 'antigravityBinaryNotFound')
    case 'ANTIGRAVITY_VERSION_DETECTION_FAILED':
      return message(locale, 'antigravityVersionDetectionFailed')
    case 'ANTIGRAVITY_VERSION_UNSUPPORTED':
      return message(locale, 'antigravityVersionUnsupported')
    case 'ANTIGRAVITY_CONFIG_INVALID':
      return message(locale, 'antigravityConfigInvalid')
    case 'ANTIGRAVITY_AUTH_REQUIRED':
      return message(locale, 'antigravityAuthRequired')
    case 'ANTIGRAVITY_QUOTA_EXCEEDED':
      return message(locale, 'antigravityQuotaExceeded')
    case 'ANTIGRAVITY_VERIFICATION_REQUIRED':
      return message(locale, 'antigravityVerificationRequired')
    case 'ANTIGRAVITY_MODEL_INVALID':
      return message(locale, 'antigravityModelInvalid')
    case 'ANTIGRAVITY_OPTION_UNSUPPORTED':
      return message(locale, 'antigravityOptionUnsupported')
    case 'ANTIGRAVITY_PROVIDER_ERROR':
      return message(locale, 'antigravityProviderError')
    case 'ACP_MODEL_INVALID':
      return message(locale, 'acpModelInvalid')
    case 'ACP_OPTION_UNSUPPORTED':
      return message(locale, 'acpOptionUnsupported')
    case 'HTTP_AGENT_AUTH_FAILED':
      return message(locale, 'httpAgentAuthFailed')
    default:
      return message(locale, 'genericError')
  }
}

function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

type ReadOnlyDeniedCategory = 'command' | 'file' | 'generic'

const READ_ONLY_DENIED_PREFIX = /^Write approval denied:\s*/i
const READ_ONLY_COMMAND_HINT =
  /(?:^|[^a-z0-9])(?:shell|bash|zsh|sh|cmd|powershell|pwsh|terminal|exec(?:ute)?|run_command|run\s+command|command|process|subprocess|rm|ls|find|grep|rg|git|cat|head|tail|chmod|mv|cp|curl|wget|npm|pnpm|node|python|kill)(?:[^a-z0-9]|$)/i
const READ_ONLY_FILE_HINT =
  /(?:^|[^a-z0-9])(?:write|edit(?:or)?|patch|replace|create|delete|remove|move|rename|modify|file|files|target_file|write_file|edit_file)(?:[^a-z0-9]|$)/i
const READ_ONLY_FILE_TOOL_PATTERN =
  /^(?:write|edit|patch|multi_edit|apply_diff|create_file|create|delete|remove|move|rename|modify|replace|write_file|edit_file|write_to_file|edit_file_content|replace_file_content|multi_replace_file_content|delete_file)$/i
const READ_ONLY_COMMAND_TOOL_PATTERN =
  /^(?:shell|bash|sh|zsh|cmd|powershell|pwsh|terminal|exec|execute|run_command|run|command|process|subprocess)$/i
const READ_ONLY_FILE_ACTION_PREFIX =
  /^(?:write_file|write_to_file|edit_file_content|edit_file|replace_file_content|multi_replace_file_content|create_file|delete_file|apply_diff|multi_edit|write|edit(?:or)?|patch|replace|create|delete|remove|move|rename|modify|file)\b/i
const READ_ONLY_COMMAND_ACTION_PREFIX =
  /^(?:shell|bash|zsh|sh|cmd|powershell|pwsh|terminal|exec(?:ute)?|run_command|run\s+command|command|process|subprocess)\b/i

function stripPathLikeTokens(message: string): string {
  return message
    .split(/\s+/)
    .filter(
      (token) =>
        !/[\\/]/.test(token) && !/\.[a-z0-9]{1,8}[.,;:!?)]*$/i.test(token),
    )
    .join(' ')
}

function classifyReadOnlyDeniedAction(job: JobRecord): ReadOnlyDeniedCategory {
  const rawMessage = (job.errorMessage ?? '')
    .replace(READ_ONLY_DENIED_PREFIX, '')
    .trim()
  if (READ_ONLY_FILE_ACTION_PREFIX.test(rawMessage)) {
    return 'file'
  }
  if (READ_ONLY_COMMAND_ACTION_PREFIX.test(rawMessage)) {
    return 'command'
  }
  const toolName = (job.lastToolName ?? '').trim()
  if (toolName !== '') {
    if (READ_ONLY_FILE_TOOL_PATTERN.test(toolName)) {
      return 'file'
    }
    if (READ_ONLY_COMMAND_TOOL_PATTERN.test(toolName)) {
      return 'command'
    }
    if (READ_ONLY_FILE_HINT.test(toolName)) {
      return 'file'
    }
    if (READ_ONLY_COMMAND_HINT.test(toolName)) {
      return 'command'
    }
  }
  if (rawMessage === '') {
    return 'generic'
  }
  const messageWithoutPaths = stripPathLikeTokens(rawMessage)
  if (READ_ONLY_COMMAND_HINT.test(messageWithoutPaths)) {
    return 'command'
  }
  if (READ_ONLY_FILE_HINT.test(messageWithoutPaths)) {
    return 'file'
  }
  return 'generic'
}

function readOnlyDeniedMessageKey(
  category: ReadOnlyDeniedCategory,
  variant: 'none' | 'workspace' | 'suggest',
): MessageKey {
  if (category === 'command') {
    return variant === 'none'
      ? 'readOnlyWriteDeniedCommand'
      : variant === 'workspace'
        ? 'readOnlyWriteDeniedCommandWorkspace'
        : 'readOnlyWriteDeniedCommandSuggestWorkspace'
  }
  if (category === 'file') {
    return variant === 'none'
      ? 'readOnlyWriteDeniedFile'
      : variant === 'workspace'
        ? 'readOnlyWriteDeniedFileWorkspace'
        : 'readOnlyWriteDeniedFileSuggestWorkspace'
  }
  return variant === 'none'
    ? 'readOnlyWriteDenied'
    : variant === 'workspace'
      ? 'readOnlyWriteDeniedWorkspace'
      : 'readOnlyWriteDeniedSuggestWorkspace'
}

function isPendingApproval(approval: PendingApprovalRecord): boolean {
  return approval.status === 'pending'
}

/**
 * Coordinates routing, policy, persistence and drivers under the
 * Wait-with-Budget contract: answers inside the sync budget are spoken in the
 * same Alexa turn, while everything else keeps running in the background.
 *
 * `confirm-write` jobs require a pre-flight PIN before the driver starts, and
 * drivers with approval support can pause a turn for a second PIN.
 */
export class JobManager implements BridgeGateway {
  private readonly config: BridgeConfig
  private readonly store: SqliteStore
  private readonly resolver: AgentWorkspaceResolver
  private readonly registry: DriverRegistryPort
  private readonly policy: PolicyEngine
  private readonly voice: VoiceFormatter
  private readonly notifications: NotificationDispatcher | undefined
  private readonly activeRuns = new Map<string, ActiveRun>()
  private readonly pinTransitions = new Map<string, Promise<void>>()
  private readonly deferredTerminalNotifications = new Map<
    string,
    DeferredTerminalNotification
  >()

  constructor(options: JobManagerOptions) {
    this.config = options.config
    this.store = options.store
    this.resolver = options.resolver
    this.registry = options.registry
    this.policy = options.policy ?? new PolicyEngine(options.config)
    this.voice =
      options.voiceFormatter ??
      new VoiceFormatter({
        maxSpokenChars: options.config.voice.maxSpokenChars,
        maxSentences: options.config.voice.maxSentences,
        llmSummarizer: options.config.voice.llmSummarizer,
      })
    this.notifications = options.notifications
  }

  async ask(input: AskBridgeInput): Promise<AskBridgeResult> {
    const locale = input.locale || this.config.alexa.defaultLocale
    const query = input.query.trim()
    const deviceId = input.deviceId?.trim() || null
    if (query === '') {
      return {
        outcome: 'error',
        errorCode: 'EMPTY_QUERY',
        speechText: message(locale, 'genericError'),
      }
    }

    const resolution = this.resolver.resolveAndPersist({
      userId: input.userId,
      locale,
      ...(input.agentHint !== undefined ? { agentHint: input.agentHint } : {}),
      ...(input.workspaceHint !== undefined
        ? { workspaceHint: input.workspaceHint }
        : {}),
    })
    if (!resolution.ok) {
      return {
        outcome: 'error',
        errorCode: resolution.errorCode,
        speechText: errorSpeech(locale, resolution.errorCode),
      }
    }

    const agentId = resolution.agentId
    const workspaceId = resolution.workspaceId
    const agent = this.config.agents[agentId]
    if (agent === undefined) {
      return {
        outcome: 'error',
        errorCode: 'AGENT_NOT_FOUND',
        speechText: errorSpeech(locale, 'AGENT_NOT_FOUND'),
      }
    }
    const agentDisplayName = agent.displayName
    const workspaceDisplayName =
      workspaceId !== null
        ? this.config.workspaces[workspaceId]?.displayName
        : undefined

    // Max one active job per (userId, agentId).
    const activeJob = this.store.findActiveJob(input.userId, agentId)
    if (activeJob !== null) {
      const result: AskBridgeResult = {
        outcome: 'already_running',
        jobId: activeJob.id,
        agentId,
        agentDisplayName,
        speechText: message(locale, 'alreadyRunning'),
      }
      if (workspaceId !== null) {
        result.workspaceId = workspaceId
      }
      if (workspaceDisplayName !== undefined) {
        result.workspaceDisplayName = workspaceDisplayName
      }
      return result
    }

    const securityMode = this.policy.resolve(agentId, workspaceId)
    if (!this.policy.isAllowed(securityMode)) {
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'AskAgentIntent',
        agentId,
        workspaceId,
        action: 'ask',
        securityMode,
        outcome: 'denied',
        detail: 'POLICY_UNKNOWN_SECURITY_MODE',
      })
      return {
        outcome: 'rejected',
        errorCode: 'POLICY_UNKNOWN_SECURITY_MODE',
        agentId,
        agentDisplayName,
        speechText: message(locale, 'genericError'),
      }
    }

    const jobId = randomUUID()
    const createdAt = nowIso()
    const externalSessionId = await this.resolveExternalSessionId(
      input.userId,
      agentId,
      workspaceId ?? '',
    )
    const prompt =
      this.config.voice.includePromptHint && externalSessionId === null
        ? this.voice.buildPrompt(
            query,
            locale,
            this.config.voice.dialogStyle,
            securityMode,
          )
        : query

    // Pre-flight confirm-write gate: fail closed without a configured PIN and
    // never spawn the driver before the PIN or the loopback Admin API approves.
    if (securityMode === 'confirm-write') {
      if (!this.policy.hasConfiguredPin()) {
        this.store.insertAuditLog({
          userId: input.userId,
          intentName: 'AskAgentIntent',
          agentId,
          workspaceId,
          action: 'ask',
          securityMode,
          outcome: 'denied',
          detail: 'PIN_NOT_CONFIGURED',
        })
        const rejected: AskBridgeResult = {
          outcome: 'rejected',
          errorCode: 'PIN_NOT_CONFIGURED',
          agentId,
          agentDisplayName,
          speechText: message(locale, 'pinNotConfigured'),
        }
        if (workspaceId !== null) {
          rejected.workspaceId = workspaceId
        }
        if (workspaceDisplayName !== undefined) {
          rejected.workspaceDisplayName = workspaceDisplayName
        }
        return rejected
      }

      const job = this.buildJob({
        jobId,
        userId: input.userId,
        agentId,
        workspaceId,
        externalSessionId,
        deviceId,
        locale,
        prompt,
        securityMode,
        status: 'needs_approval',
        createdAt,
      })
      this.store.insertJob(job)
      this.store.upsertUserContext(input.userId, {
        lastJobId: jobId,
        ...(deviceId !== null ? { lastDeviceId: deviceId } : {}),
      })
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'AskAgentIntent',
        agentId,
        workspaceId,
        jobId,
        action: 'job_created',
        securityMode,
        outcome: 'allowed',
        detail: query.slice(0, 500),
      })

      const approval: PendingApprovalRecord = {
        id: randomUUID(),
        jobId,
        userId: input.userId,
        agentId,
        workspaceId,
        kind: 'preflight',
        driverApprovalId: null,
        summary: query.slice(0, 200),
        status: 'pending',
        expiresAt: new Date(
          Date.now() + this.config.security.approvalTtlMs,
        ).toISOString(),
        createdAt: nowIso(),
        resolvedAt: null,
      }
      this.store.insertPendingApproval(approval)
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'AskAgentIntent',
        agentId,
        workspaceId,
        jobId,
        action: 'approval_requested',
        securityMode,
        outcome: 'needs_approval',
        detail: 'preflight',
      })

      const result: AskBridgeResult = {
        outcome: 'needs_approval',
        jobId,
        approvalId: approval.id,
        agentId,
        agentDisplayName,
        speechText: message(locale, 'pinRequiredPreflight', {
          agent: agentDisplayName,
        }),
      }
      if (workspaceId !== null) {
        result.workspaceId = workspaceId
      }
      if (workspaceDisplayName !== undefined) {
        result.workspaceDisplayName = workspaceDisplayName
      }
      return result
    }

    const job = this.buildJob({
      jobId,
      userId: input.userId,
      agentId,
      workspaceId,
      externalSessionId,
      deviceId,
      locale,
      prompt,
      securityMode,
      status: 'queued',
      createdAt,
    })
    this.store.insertJob(job)
    this.store.upsertUserContext(input.userId, {
      lastJobId: jobId,
      ...(deviceId !== null ? { lastDeviceId: deviceId } : {}),
    })
    this.store.insertAuditLog({
      userId: input.userId,
      intentName: 'AskAgentIntent',
      agentId,
      workspaceId,
      jobId,
      action: 'job_created',
      securityMode,
      outcome: 'allowed',
      detail: query.slice(0, 500),
    })

    let driver: AgentDriver | undefined
    try {
      driver = this.registry.getDriver(agent.driver, agent.driverConfig)
    } catch (error) {
      const detail = (error as Error).message
      this.store.updateJob(jobId, {
        status: 'failed',
        errorCode: 'DRIVER_CONFIG_INVALID',
        errorMessage: detail,
        completedAt: nowIso(),
      })
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'AskAgentIntent',
        agentId,
        workspaceId,
        jobId,
        action: 'job_failed',
        securityMode,
        outcome: 'failed',
        detail: `DRIVER_CONFIG_INVALID: ${detail}`.slice(0, 500),
      })
      return {
        outcome: 'error',
        jobId,
        errorCode: 'DRIVER_CONFIG_INVALID',
        agentId,
        agentDisplayName,
        speechText: errorSpeech(locale, 'DRIVER_CONFIG_INVALID'),
      }
    }
    if (driver === undefined) {
      this.store.updateJob(jobId, {
        status: 'failed',
        errorCode: 'DRIVER_NOT_FOUND',
        errorMessage: `Driver "${agent.driver}" is not registered`,
        completedAt: nowIso(),
      })
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'AskAgentIntent',
        agentId,
        workspaceId,
        jobId,
        action: 'job_failed',
        securityMode,
        outcome: 'failed',
        detail: 'DRIVER_NOT_FOUND',
      })
      return {
        outcome: 'error',
        jobId,
        errorCode: 'DRIVER_NOT_FOUND',
        agentId,
        agentDisplayName,
        speechText: errorSpeech(locale, 'DRIVER_NOT_FOUND'),
      }
    }

    return await this.startAndWait({
      job,
      input,
      locale,
      agentDisplayName,
      driver,
      driverConfig: agent.driverConfig,
      ...(workspaceDisplayName !== undefined ? { workspaceDisplayName } : {}),
    })
  }

  private buildJob(params: {
    jobId: string
    userId: string
    agentId: string
    workspaceId: string | null
    externalSessionId: string | null
    deviceId: string | null
    locale: string
    prompt: string
    securityMode: SecurityMode
    status: JobStatus
    createdAt: string
  }): JobRecord {
    return {
      id: params.jobId,
      userId: params.userId,
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      externalSessionId: params.externalSessionId,
      deviceId: params.deviceId,
      locale: params.locale,
      prompt: params.prompt,
      securityMode: params.securityMode,
      status: params.status,
      progressSummary: null,
      lastToolName: null,
      lastProgressTarget: null,
      lastProgressTargetKind: null,
      toolCallCount: 0,
      rawResult: null,
      spokenResult: null,
      errorCode: null,
      errorMessage: null,
      createdAt: params.createdAt,
      updatedAt: params.createdAt,
      completedAt: null,
    }
  }

  private getActivePinLockout(userId: string): {
    lockedUntil: string
  } | null {
    const state = this.store.getPinAttemptState(userId)
    if (
      state.lockedUntil !== null &&
      Date.parse(state.lockedUntil) > Date.now()
    ) {
      return { lockedUntil: state.lockedUntil }
    }
    return null
  }

  private lockedOutPinResult(locale: string): ConfirmPinResult {
    return {
      outcome: 'locked_out',
      errorCode: 'PIN_LOCKED_OUT',
      speechText: message(locale, 'pinLockedOut'),
    }
  }

  private async withPinTransitionLock<T>(
    userId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.pinTransitions.get(userId)
    if (previous === undefined) {
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      this.pinTransitions.set(userId, gate)
      try {
        return await task()
      } finally {
        release()
        if (this.pinTransitions.get(userId) === gate) {
          this.pinTransitions.delete(userId)
        }
      }
    }

    let releaseNext: () => void = () => undefined
    const nextGate = new Promise<void>((resolve) => {
      releaseNext = resolve
    })
    const tail = previous.then(() => nextGate)
    this.pinTransitions.set(userId, tail)
    await previous
    try {
      return await task()
    } finally {
      releaseNext()
      if (this.pinTransitions.get(userId) === tail) {
        this.pinTransitions.delete(userId)
      }
    }
  }

  private async rejectApprovalForLockout(
    approval: PendingApprovalRecord,
  ): Promise<void> {
    this.store.updatePendingApprovalStatus(approval.id, 'rejected')
    this.respondHeldApproval(approval, false)
    const job = this.store.getJob(approval.jobId)
    if (job !== null && !isTerminal(job.status)) {
      await this.cancelJobWithCode(
        job,
        'ConfirmPinIntent',
        'PIN_LOCKED_OUT',
        'Too many incorrect PIN attempts',
      )
    }
  }

  private async expirePendingApproval(
    approval: PendingApprovalRecord,
    intentName: string,
    locale: string,
  ): Promise<ConfirmPinResult> {
    this.store.updatePendingApprovalStatus(approval.id, 'expired')
    this.respondHeldApproval(approval, false)
    const job = this.store.getJob(approval.jobId)
    if (job !== null && !isTerminal(job.status)) {
      await this.cancelJobWithCode(
        job,
        intentName,
        'APPROVAL_EXPIRED',
        'Approval window expired',
      )
    }
    this.store.insertAuditLog({
      userId: approval.userId,
      intentName,
      agentId: approval.agentId,
      workspaceId: approval.workspaceId,
      jobId: approval.jobId,
      action: 'approval_expired',
      outcome: 'expired',
      detail: null,
    })
    return {
      outcome: 'expired',
      jobId: approval.jobId,
      approvalId: approval.id,
      errorCode: 'APPROVAL_EXPIRED',
      speechText: message(locale, 'approvalExpired'),
    }
  }

  async confirmPin(input: ConfirmPinInput): Promise<ConfirmPinResult> {
    return await this.withPinTransitionLock(input.userId, async () =>
      this.confirmPinLocked(input),
    )
  }

  private async confirmPinLocked(
    input: ConfirmPinInput,
  ): Promise<ConfirmPinResult> {
    const locale = input.locale || this.config.alexa.defaultLocale
    const deviceId = input.deviceId?.trim()
    if (deviceId !== undefined && deviceId !== '') {
      this.store.upsertUserContext(input.userId, { lastDeviceId: deviceId })
    }
    const lockState = this.getActivePinLockout(input.userId)
    if (lockState !== null) {
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'ConfirmPinIntent',
        action: 'pin_verify',
        outcome: 'locked_out',
        detail: lockState.lockedUntil,
      })
      return this.lockedOutPinResult(locale)
    }

    const approval = this.store.findLatestPendingApprovalForUser(input.userId)
    if (approval === null) {
      return {
        outcome: 'no_pending_approval',
        speechText: message(locale, 'noPendingApproval'),
      }
    }
    this.cancelDeferredNotification(approval.jobId)

    if (Date.parse(approval.expiresAt) <= Date.now()) {
      return await this.expirePendingApproval(
        approval,
        'ConfirmPinIntent',
        locale,
      )
    }

    if (!this.policy.hasConfiguredPin()) {
      return {
        outcome: 'error',
        jobId: approval.jobId,
        approvalId: approval.id,
        errorCode: 'PIN_NOT_CONFIGURED',
        speechText: message(locale, 'pinNotConfigured'),
      }
    }

    const pinValid = await this.policy.verifyUserPin(input.pin)

    const lockout = this.getActivePinLockout(input.userId)
    if (lockout !== null) {
      const currentApproval = this.store.getPendingApproval(approval.id)
      if (
        currentApproval !== null &&
        currentApproval.userId === input.userId &&
        isPendingApproval(currentApproval)
      ) {
        await this.rejectApprovalForLockout(currentApproval)
      }
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'ConfirmPinIntent',
        action: 'pin_verify',
        outcome: 'locked_out',
        detail: lockout.lockedUntil,
      })
      return this.lockedOutPinResult(locale)
    }

    const currentApproval = this.store.getPendingApproval(approval.id)
    if (
      currentApproval === null ||
      currentApproval.userId !== input.userId ||
      !isPendingApproval(currentApproval)
    ) {
      return {
        outcome: 'no_pending_approval',
        speechText: message(locale, 'noPendingApproval'),
      }
    }
    if (Date.parse(currentApproval.expiresAt) <= Date.now()) {
      return await this.expirePendingApproval(
        currentApproval,
        'ConfirmPinIntent',
        locale,
      )
    }

    if (!pinValid) {
      const attempt = this.store.recordPinFailure(
        input.userId,
        this.config.security.maxPinAttempts,
        this.config.security.lockoutDurationMs,
      )
      if (attempt.lockedOut) {
        await this.rejectApprovalForLockout(currentApproval)
        this.store.insertAuditLog({
          userId: input.userId,
          intentName: 'ConfirmPinIntent',
          agentId: currentApproval.agentId,
          workspaceId: currentApproval.workspaceId,
          jobId: currentApproval.jobId,
          action: 'pin_verify',
          outcome: 'locked_out',
          detail: `attempts=${String(attempt.failedAttempts)}`,
        })
        return {
          outcome: 'locked_out',
          jobId: currentApproval.jobId,
          approvalId: currentApproval.id,
          remainingAttempts: 0,
          errorCode: 'PIN_LOCKED_OUT',
          speechText: message(locale, 'pinLockedOut'),
        }
      }

      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'ConfirmPinIntent',
        agentId: currentApproval.agentId,
        workspaceId: currentApproval.workspaceId,
        jobId: currentApproval.jobId,
        action: 'pin_verify',
        outcome: 'invalid_pin',
        detail: `remaining=${String(attempt.remainingAttempts)}`,
      })
      return {
        outcome: 'invalid_pin',
        jobId: currentApproval.jobId,
        approvalId: currentApproval.id,
        remainingAttempts: attempt.remainingAttempts,
        errorCode: 'PIN_INVALID',
        speechText: message(locale, 'pinInvalid', {
          remaining: String(attempt.remainingAttempts),
        }),
      }
    }

    this.store.resetPinAttempts(input.userId)
    const result = await this.approveAndWait(
      currentApproval,
      locale,
      'ConfirmPinIntent',
    )
    return this.toConfirmPinResult(result)
  }

  private toConfirmPinResult(result: AskBridgeResult): ConfirmPinResult {
    const outcome =
      result.outcome === 'error' || result.outcome === 'rejected'
        ? 'error'
        : result.outcome === 'already_running'
          ? 'pending'
          : result.outcome
    const mapped: ConfirmPinResult = {
      outcome,
      speechText: result.speechText,
    }
    if (result.jobId !== undefined) {
      mapped.jobId = result.jobId
    }
    if (result.approvalId !== undefined) {
      mapped.approvalId = result.approvalId
    }
    if (result.errorCode !== undefined) {
      mapped.errorCode = result.errorCode
    }
    return mapped
  }

  async resolveApproval(
    approvalId: string,
    approved: boolean,
  ): Promise<ResolveApprovalResult> {
    return await this.resolveApprovalById(approvalId, approved)
  }

  listApprovals(
    options: { status?: ApprovalStatus; limit?: number } = {},
  ): PendingApprovalRecord[] {
    return this.store.listPendingApprovals(options)
  }

  async resolveApprovalById(
    approvalId: string,
    approved: boolean,
  ): Promise<ResolveApprovalResult> {
    const approval = this.store.getPendingApproval(approvalId)
    if (approval === null) {
      return { found: false, resolved: false }
    }
    const job = this.store.getJob(approval.jobId)
    if (!isPendingApproval(approval)) {
      return { found: true, resolved: false, approval, job }
    }
    this.cancelDeferredNotification(approval.jobId)

    // Approval TTL is lazy: a row can still be "pending" long after its
    // expiresAt. Never let the Admin API bypass the confirmation window.
    if (Date.parse(approval.expiresAt) <= Date.now()) {
      this.store.updatePendingApprovalStatus(approval.id, 'expired')
      this.respondHeldApproval(approval, false)
      if (job !== null && !isTerminal(job.status)) {
        await this.cancelJobWithCode(
          job,
          'AdminApi',
          'APPROVAL_EXPIRED',
          'Approval window expired',
        )
      }
      this.store.insertAuditLog({
        userId: approval.userId,
        intentName: 'AdminApi',
        agentId: approval.agentId,
        workspaceId: approval.workspaceId,
        jobId: approval.jobId,
        action: 'approval_expired',
        outcome: 'expired',
        detail: approval.id,
      })
      return {
        found: true,
        resolved: false,
        approval: this.store.getPendingApproval(approvalId) ?? approval,
        job: this.store.getJob(approval.jobId),
      }
    }

    if (!approved) {
      this.store.updatePendingApprovalStatus(approval.id, 'rejected')
      this.respondHeldApproval(approval, false)
      if (job !== null && !isTerminal(job.status)) {
        await this.cancelJobWithCode(
          job,
          'AdminApi',
          'APPROVAL_REJECTED',
          `Approval rejected via admin API: ${approval.summary}`,
        )
      }
      this.store.insertAuditLog({
        userId: approval.userId,
        intentName: 'AdminApi',
        agentId: approval.agentId,
        workspaceId: approval.workspaceId,
        jobId: approval.jobId,
        action: 'approval_rejected',
        outcome: 'rejected',
        detail: approval.id,
      })
      return {
        found: true,
        resolved: true,
        approval: this.store.getPendingApproval(approvalId) ?? approval,
        job: this.store.getJob(approval.jobId),
      }
    }

    const result = await this.approveAndWait(
      approval,
      this.config.alexa.defaultLocale,
      'AdminApi',
      50,
    )
    void result
    return {
      found: true,
      resolved: true,
      approval: this.store.getPendingApproval(approvalId) ?? approval,
      job: this.store.getJob(approval.jobId),
    }
  }

  private respondHeldApproval(
    approval: PendingApprovalRecord,
    approved: boolean,
  ): void {
    if (approval.driverApprovalId === null) {
      return
    }
    const entry = this.activeRuns.get(approval.jobId)
    if (entry?.handle?.respondApproval !== undefined) {
      void entry.handle
        .respondApproval(approval.driverApprovalId, approved)
        .catch(() => undefined)
    }
  }

  private async approveAndWait(
    approval: PendingApprovalRecord,
    locale: string,
    intentName: string,
    maxWaitMs = this.config.alexa.syncBudgetMs,
  ): Promise<AskBridgeResult> {
    const pendingApproval = this.store.getPendingApproval(approval.id)
    if (
      pendingApproval === null ||
      pendingApproval.userId !== approval.userId ||
      !isPendingApproval(pendingApproval)
    ) {
      return {
        outcome: 'error',
        jobId: approval.jobId,
        errorCode: 'APPROVAL_NOT_PENDING',
        speechText: message(locale, 'noPendingApproval'),
      }
    }
    this.store.updatePendingApprovalStatus(approval.id, 'approved')
    this.store.insertAuditLog({
      userId: approval.userId,
      intentName,
      agentId: approval.agentId,
      workspaceId: approval.workspaceId,
      jobId: approval.jobId,
      action: 'approval_granted',
      outcome: 'approved',
      detail: approval.kind,
    })

    const job = this.store.getJob(approval.jobId)
    if (job === null) {
      return {
        outcome: 'error',
        errorCode: 'JOB_NOT_FOUND',
        speechText: message(locale, 'jobNotFound'),
      }
    }
    if (isTerminal(job.status)) {
      const base: AskBridgeResult = {
        outcome: 'pending',
        jobId: job.id,
        agentId: job.agentId,
        agentDisplayName:
          this.config.agents[job.agentId]?.displayName ?? job.agentId,
        speechText: message(locale, 'pendingAck'),
      }
      if (job.workspaceId !== null) {
        base.workspaceId = job.workspaceId
      }
      return this.resultFromJob(
        job.id,
        locale,
        this.config.agents[job.agentId]?.displayName ?? job.agentId,
        base,
      )
    }

    if (approval.kind === 'preflight') {
      const agent = this.config.agents[job.agentId]
      if (agent === undefined) {
        return {
          outcome: 'error',
          jobId: job.id,
          errorCode: 'AGENT_NOT_FOUND',
          speechText: errorSpeech(locale, 'AGENT_NOT_FOUND'),
        }
      }
      let driver: AgentDriver | undefined
      try {
        driver = this.registry.getDriver(agent.driver, agent.driverConfig)
      } catch (error) {
        const detail = (error as Error).message
        this.store.updateJob(job.id, {
          status: 'failed',
          errorCode: 'DRIVER_CONFIG_INVALID',
          errorMessage: detail,
          completedAt: nowIso(),
        })
        this.store.insertAuditLog({
          userId: job.userId,
          intentName,
          agentId: job.agentId,
          workspaceId: job.workspaceId,
          jobId: job.id,
          action: 'job_failed',
          securityMode: job.securityMode,
          outcome: 'failed',
          detail: `DRIVER_CONFIG_INVALID: ${detail}`.slice(0, 500),
        })
        return {
          outcome: 'error',
          jobId: job.id,
          errorCode: 'DRIVER_CONFIG_INVALID',
          speechText: errorSpeech(locale, 'DRIVER_CONFIG_INVALID'),
        }
      }
      if (driver === undefined) {
        this.store.updateJob(job.id, {
          status: 'failed',
          errorCode: 'DRIVER_NOT_FOUND',
          errorMessage: `Driver "${agent.driver}" is not registered`,
          completedAt: nowIso(),
        })
        return {
          outcome: 'error',
          jobId: job.id,
          errorCode: 'DRIVER_NOT_FOUND',
          speechText: errorSpeech(locale, 'DRIVER_NOT_FOUND'),
        }
      }
      return await this.startAndWait({
        job,
        input: { userId: job.userId, locale },
        locale,
        agentDisplayName: agent.displayName,
        driver,
        driverConfig: agent.driverConfig,
        securityModeOverride: 'confirm-write',
        waitBudgetMs: maxWaitMs,
      })
    }

    const entry = this.activeRuns.get(job.id)
    if (entry === undefined) {
      this.store.updateJob(job.id, {
        status: 'failed',
        errorCode: 'APPROVAL_TARGET_GONE',
        errorMessage: 'The running job is no longer active',
        completedAt: nowIso(),
      })
      return {
        outcome: 'error',
        jobId: job.id,
        errorCode: 'APPROVAL_TARGET_GONE',
        speechText: message(locale, 'genericError'),
      }
    }

    this.store.updateJob(job.id, { status: 'running' })
    const handle = entry.handle
    if (
      handle !== undefined &&
      handle !== null &&
      handle.respondApproval !== undefined &&
      approval.driverApprovalId !== null
    ) {
      try {
        await handle.respondApproval(approval.driverApprovalId, true)
      } catch (error) {
        this.store.updateJob(job.id, {
          status: 'failed',
          errorCode: 'APPROVAL_RESPONSE_FAILED',
          errorMessage: (error as Error).message,
          completedAt: nowIso(),
        })
        entry.finalize()
        return {
          outcome: 'error',
          jobId: job.id,
          errorCode: 'APPROVAL_RESPONSE_FAILED',
          speechText: message(locale, 'genericError'),
        }
      }
    }

    const agentDisplayName =
      this.config.agents[job.agentId]?.displayName ?? job.agentId
    return await this.waitForActiveJob(
      entry,
      job,
      locale,
      agentDisplayName,
      maxWaitMs,
    )
  }

  /** Returns the cleaned prompt; a consumed agent name never reaches the driver. */
  parseAgentPrompt(transcript: string, locale?: string): AgentHintParseResult {
    // Include disabled agents on purpose: if the user explicitly names one,
    // the resolver must fail closed with AGENT_NOT_FOUND instead of silently
    // routing the request to the active/default agent.
    const entities = Object.entries(this.config.agents).map(([id, agent]) => ({
      id,
      displayName: agent.displayName,
      aliases: agent.aliases,
    }))
    return extractAgentHint(transcript, entities, locale)
  }

  /** Preserves `lastJobId` so `ResultIntent` survives a re-opened skill. */
  async startConversation(
    userId: string,
    deviceId?: string,
  ): Promise<ConversationResetResult> {
    const trimmedDeviceId = deviceId?.trim()
    if (trimmedDeviceId !== undefined && trimmedDeviceId !== '') {
      this.store.upsertUserContext(userId, { lastDeviceId: trimmedDeviceId })
    }
    if (!this.config.sessions.resetOnLaunch) {
      return { sessionsCleared: 0, lastJobCleared: false }
    }
    // Never wipe agent sessions while a job is actively running or waiting for
    // PIN confirmation on behalf of this user.
    const activeJob = this.store.findLatestActiveJob(userId)
    if (activeJob !== null) {
      return { sessionsCleared: 0, lastJobCleared: false }
    }
    const pendingApproval = this.store.findLatestPendingApprovalForUser(userId)
    if (pendingApproval !== null) {
      return { sessionsCleared: 0, lastJobCleared: false }
    }
    const sessions = this.store.listSessionsForUser(userId)
    const sessionsCleared = this.store.clearSessionsForUser(userId)
    await this.disposeSessions(
      sessions.map((session) => session.externalSessionId),
    )
    return { sessionsCleared, lastJobCleared: false }
  }

  /** Forgets agent sessions and the last-job pointer; stored results remain. */
  async newConversation(userId: string): Promise<ConversationResetResult> {
    const sessions = this.store.listSessionsForUser(userId)
    const sessionsCleared = this.store.clearSessionsForUser(userId)
    const lastJobCleared = this.store.clearLastJob(userId)
    await this.disposeSessions(
      sessions.map((session) => session.externalSessionId),
    )
    return { sessionsCleared, lastJobCleared }
  }

  async clearAgentSession(
    userId: string,
    agentId: string,
    workspaceId?: string | null,
  ): Promise<{ cleared: boolean }> {
    const key = workspaceId ?? ''
    const session = this.store.getSessionRecord(userId, agentId, key)
    const cleared = this.store.clearUserSession(userId, agentId, key)
    if (cleared && session !== null) {
      await this.disposeSession(session.externalSessionId)
    }
    return { cleared }
  }

  async getActiveContext(userId: string): Promise<ActiveContextResult> {
    const context = this.store.getUserContext(userId)
    const isEnabled = (agentId: string | null | undefined): agentId is string =>
      agentId !== null &&
      agentId !== undefined &&
      this.config.agents[agentId]?.enabled === true

    const workspaceId =
      context?.activeWorkspaceId !== null &&
      context?.activeWorkspaceId !== undefined &&
      context.activeWorkspaceId in this.config.workspaces
        ? context.activeWorkspaceId
        : this.config.defaults.workspaceId !== undefined &&
            this.config.defaults.workspaceId in this.config.workspaces
          ? this.config.defaults.workspaceId
          : null

    let agentId: string | undefined
    if (isEnabled(context?.activeAgentId)) {
      agentId = context.activeAgentId
    } else if (workspaceId !== null) {
      const workspaceDefault =
        this.config.workspaces[workspaceId]?.defaultAgentId
      if (isEnabled(workspaceDefault)) {
        agentId = workspaceDefault
      }
    }
    if (agentId === undefined && isEnabled(this.config.defaults.agentId)) {
      agentId = this.config.defaults.agentId
    }
    if (agentId === undefined) {
      const enabledAgents = Object.entries(this.config.agents).filter(
        ([, agent]) => agent.enabled,
      )
      if (enabledAgents.length === 1) {
        agentId = enabledAgents[0]?.[0]
      }
    }

    const result: ActiveContextResult = {}
    if (agentId !== undefined) {
      result.agentId = agentId
      result.agentDisplayName =
        this.config.agents[agentId]?.displayName ?? agentId
    }
    if (workspaceId !== null) {
      result.workspaceId = workspaceId
      result.workspaceDisplayName =
        this.config.workspaces[workspaceId]?.displayName ?? workspaceId
    }
    return result
  }

  async listSwitchOptions(userId: string): Promise<SwitchOptionsSnapshot> {
    const active = await this.getActiveContext(userId)
    const agents = Object.entries(this.config.agents)
      .filter(([, agent]) => agent.enabled)
      .map(([id, agent]) => ({
        id,
        displayName: agent.displayName,
        aliases: [...agent.aliases],
      }))
    const workspaces = Object.entries(this.config.workspaces).map(
      ([id, workspace]) => ({
        id,
        displayName: workspace.displayName,
        aliases: [...workspace.aliases],
      }),
    )
    return {
      ...(active.agentId !== undefined
        ? { activeAgentId: active.agentId }
        : {}),
      activeWorkspaceId: active.workspaceId ?? null,
      agents,
      workspaces,
    }
  }

  async classifyAskCommand(input: {
    userId: string
    locale: string
    query: string
  }): Promise<RescuedCommand | null> {
    const activeJob = this.store.findLatestActiveJob(input.userId)
    return classifyRescuedCommand({
      query: input.query,
      locale: input.locale,
      userId: input.userId,
      resolver: this.resolver,
      hasActiveJob: activeJob !== null,
    })
  }

  async detachFromVoice(userId: string, jobId?: string): Promise<void> {
    const job =
      jobId !== undefined
        ? this.getOwnedJob(userId, jobId)
        : this.store.findLatestActiveJob(userId)
    if (job === null) {
      return
    }
    const entry = this.activeRuns.get(job.id)
    if (entry !== undefined) {
      entry.detachedFromVoice = true
      entry.voiceSessionActive = false
    }
    this.flushDeferredNotification(job.id, userId)
  }

  async endVoiceSession(userId: string, deviceId?: string): Promise<void> {
    const normalizedDevice = deviceId?.trim()
    const effectiveDevice =
      normalizedDevice === undefined || normalizedDevice === ''
        ? undefined
        : normalizedDevice
    const matchesDevice = (entryDeviceId: string | null): boolean =>
      effectiveDevice === undefined ||
      entryDeviceId === null ||
      entryDeviceId === effectiveDevice
    for (const entry of this.activeRuns.values()) {
      if (entry.userId !== userId || !matchesDevice(entry.deviceId)) {
        continue
      }
      entry.voiceSessionActive = false
      entry.lastVoicePollAt = null
      entry.detachedFromVoice = true
    }
    for (const [jobId, deferred] of [
      ...this.deferredTerminalNotifications.entries(),
    ]) {
      if (deferred.userId !== userId || !matchesDevice(deferred.deviceId)) {
        continue
      }
      this.flushDeferredNotification(jobId, userId)
    }
  }

  private flushDeferredNotification(jobId: string, userId?: string): void {
    const deferred = this.deferredTerminalNotifications.get(jobId)
    if (deferred === undefined) {
      return
    }
    if (userId !== undefined && deferred.userId !== userId) {
      return
    }
    this.deferredTerminalNotifications.delete(jobId)
    clearTimeout(deferred.timer)
    try {
      this.notifications?.notifyEvent(deferred.event, deferred.options)
    } catch {
      // Outbound delivery must never affect job state or the Alexa turn.
    }
  }

  private cancelDeferredNotification(jobId: string): void {
    const deferred = this.deferredTerminalNotifications.get(jobId)
    if (deferred === undefined) {
      return
    }
    clearTimeout(deferred.timer)
    this.deferredTerminalNotifications.delete(jobId)
  }

  private async disposeSession(externalSessionId: string): Promise<void> {
    try {
      await this.registry.disposeSession?.(externalSessionId)
    } catch {
      // Driver cleanup must never block session clearing.
    }
  }

  private async disposeSessions(externalSessionIds: string[]): Promise<void> {
    for (const externalSessionId of externalSessionIds) {
      await this.disposeSession(externalSessionId)
    }
  }

  private async startAndWait(params: {
    job: JobRecord
    input: Pick<AskBridgeInput, 'userId' | 'locale' | 'onProgress'>
    locale: string
    agentDisplayName: string
    driver: AgentDriver
    driverConfig: Record<string, unknown>
    workspaceDisplayName?: string
    securityModeOverride?: SecurityMode
    waitBudgetMs?: number
  }): Promise<AskBridgeResult> {
    const { job, input, locale, agentDisplayName, driver, driverConfig } =
      params
    const securityMode = params.securityModeOverride ?? job.securityMode
    const jobId = job.id

    this.store.updateJob(jobId, { status: 'running' })
    this.safeProgress(input, {
      jobId,
      agentDisplayName,
      speechText: message(locale, 'progressiveWorking', {
        agent: agentDisplayName,
      }),
    })

    let finished = false
    let finalized = false
    let lastProgressSignature: string | undefined
    let lastProgressSpeech: string | undefined
    let progressNotifyCount = 0
    let lastProgressNotifyAt: number | null = null
    let lastNotifiedCategory: ToolCategory | null = null
    const workspacePath =
      job.workspaceId !== null
        ? this.config.workspaces[job.workspaceId]?.path
        : undefined

    const finalize = (): void => {
      if (finalized) {
        return
      }
      finalized = true
      clearTimeout(timeoutTimer)
      this.activeRuns.delete(jobId)
      this.notifyWaiters(entry)
    }

    const rejectHeldApprovals = (jobRecordId: string): void => {
      const approvals = this.store
        .listPendingApprovals({ status: 'pending', limit: 100 })
        .filter((approval) => approval.jobId === jobRecordId)
      this.store.cancelPendingApprovalsForJob(jobRecordId)
      const active = this.activeRuns.get(jobRecordId)
      if (active?.handle?.respondApproval !== undefined) {
        for (const approval of approvals) {
          if (approval.driverApprovalId !== null) {
            void active.handle
              .respondApproval(approval.driverApprovalId, false)
              .catch(() => undefined)
          }
        }
      }
    }

    const failJob = (code: string, detail: string): void => {
      if (finished) {
        return
      }
      finished = true
      this.store.updateJob(jobId, {
        status: 'failed',
        errorCode: code,
        errorMessage: detail,
        completedAt: nowIso(),
      })
      this.store.insertAuditLog({
        userId: job.userId,
        intentName: 'AskAgentIntent',
        agentId: job.agentId,
        workspaceId: job.workspaceId,
        jobId,
        action: 'job_failed',
        securityMode,
        outcome: 'failed',
        detail: `${code}: ${detail}`.slice(0, 500),
      })
      if (entry.notifyOnTerminal) {
        this.notifyTerminal(jobId, 'job.failed', {
          error: { code, message: detail },
        })
      }
      rejectHeldApprovals(jobId)
      const active = this.activeRuns.get(jobId)
      if (active !== undefined) {
        active.cancelRequested = true
        if (active.handle !== null) {
          void active.handle.cancel().catch(() => undefined)
        }
      }
      finalize()
    }

    const completeJob = (rawText: string, spokenSummary?: string): void => {
      if (finished) {
        return
      }
      finished = true
      void (async () => {
        let spokenResult: string
        try {
          spokenResult = await this.voice.formatForSpeechAsync(
            rawText,
            spokenSummary,
            locale,
          )
        } catch {
          spokenResult = this.voice.formatForSpeech(
            rawText,
            spokenSummary,
            locale,
          )
        }
        if (finalized) {
          return
        }
        this.store.updateJob(jobId, {
          status: 'completed',
          rawResult: rawText,
          spokenResult,
          completedAt: nowIso(),
        })
        this.store.insertAuditLog({
          userId: job.userId,
          intentName: 'AskAgentIntent',
          agentId: job.agentId,
          workspaceId: job.workspaceId,
          jobId,
          action: 'job_completed',
          securityMode,
          outcome: 'completed',
          detail: null,
        })
        if (entry.notifyOnTerminal) {
          this.notifyTerminal(jobId, 'job.completed', {
            resultText: spokenResult,
            rawResult: rawText,
          })
        }
        finalize()
      })()
    }

    const emit = (event: NormalizedEvent): void => {
      if (finished) {
        return
      }
      switch (event.type) {
        case 'session_bound': {
          this.store.upsertSession(
            job.userId,
            job.agentId,
            job.workspaceId ?? '',
            event.externalSessionId,
          )
          this.store.updateJobSessionId(jobId, event.externalSessionId)
          break
        }
        case 'progress': {
          const summary = sanitizeProgressSummary(event.summary, workspacePath)
          const rawKind = event.targetKind
          const targetKind: ProgressTargetKind | undefined =
            rawKind === 'file' || rawKind === 'command' || rawKind === 'host'
              ? rawKind
              : undefined
          const safeTarget =
            targetKind === undefined
              ? undefined
              : sanitizeProgressTarget(targetKind, event.target)
          const count =
            event.isUpdate === true
              ? this.store.updateJobToolProgress(
                  jobId,
                  summary,
                  event.toolName,
                  safeTarget,
                  safeTarget === undefined ? undefined : targetKind,
                )
              : this.store.incrementJobToolProgress(
                  jobId,
                  summary,
                  event.toolName,
                  safeTarget,
                  safeTarget === undefined ? undefined : targetKind,
                )
          const category = classifyToolCategory(event.toolName, summary)
          const detail = this.config.voice.progressDetail
          const speech = formatToolProgressSpeech({
            locale,
            agentDisplayName,
            toolName: event.toolName,
            progressSummary: summary,
            progressDetail: detail,
            target: safeTarget,
            targetKind: safeTarget === undefined ? undefined : targetKind,
            toolCallCount: count,
          })
          const signature =
            detail === 'off'
              ? 'off'
              : detail === 'general'
                ? category
                : `${category}|${targetKind ?? ''}|${safeTarget ?? ''}|${
                    category === 'other'
                      ? (event.toolName ?? summary ?? '')
                      : ''
                  }`
          if (
            signature !== lastProgressSignature &&
            speech !== lastProgressSpeech
          ) {
            lastProgressSignature = signature
            lastProgressSpeech = speech
            const info = { jobId, agentDisplayName, speechText: speech }
            this.safeProgress(input, info)
            for (const listener of [...entry.progressListeners]) {
              try {
                listener(info)
              } catch {
                // Wait-on-Check progress listeners must never break a job.
              }
            }
          } else {
            lastProgressSignature = signature
            lastProgressSpeech = speech
          }
          const progressConfig = this.config.notifications.progress
          if (
            this.notifications !== undefined &&
            this.config.notifications.enabled &&
            progressConfig.enabled &&
            this.notifications.hasSubscriber('job.progress')
          ) {
            const now = Date.now()
            const recentPoll =
              entry.lastVoicePollAt !== null &&
              now - entry.lastVoicePollAt <= VOICE_POLL_GRACE_MS
            const activelyPolling = !entry.detachedFromVoice && recentPoll
            const detached =
              entry.detachedFromVoice ||
              (entry.notifyOnTerminal && !activelyPolling)
            if (
              detached &&
              !activelyPolling &&
              progressNotifyCount < progressConfig.maxUpdatesPerJob &&
              (lastProgressNotifyAt === null ||
                now - lastProgressNotifyAt >= progressConfig.minIntervalMs) &&
              (!progressConfig.onlyOnPhaseChange ||
                lastNotifiedCategory === null ||
                lastNotifiedCategory !== category)
            ) {
              progressNotifyCount += 1
              lastProgressNotifyAt = now
              lastNotifiedCategory = category
              this.notifyProgress(jobId, speech)
            }
          }
          break
        }
        case 'needs_approval': {
          const summary = sanitizeProgressSummary(event.summary, workspacePath)
          // Fail closed whenever the approval cannot be safely delegated.
          if (
            securityMode === 'read-only' ||
            !driver.capabilities.approvalGate ||
            entry.handle?.respondApproval === undefined
          ) {
            if (entry.handle?.respondApproval !== undefined) {
              void entry.handle
                .respondApproval(event.approvalId, false)
                .catch(() => undefined)
            }
            failJob(
              'READ_ONLY_WRITE_DENIED',
              `Write approval denied: ${summary}`,
            )
            break
          }

          if (!this.policy.hasConfiguredPin()) {
            void entry.handle
              .respondApproval(event.approvalId, false)
              .catch(() => undefined)
            failJob('PIN_NOT_CONFIGURED', `Approval requested: ${summary}`)
            break
          }

          this.store.updateJob(jobId, {
            status: 'needs_approval',
            progressSummary: summary,
          })
          const approval: PendingApprovalRecord = {
            id: randomUUID(),
            jobId,
            userId: job.userId,
            agentId: job.agentId,
            workspaceId: job.workspaceId,
            kind: 'midrun',
            driverApprovalId: event.approvalId,
            summary,
            status: 'pending',
            expiresAt: new Date(
              Date.now() + this.config.security.approvalTtlMs,
            ).toISOString(),
            createdAt: nowIso(),
            resolvedAt: null,
          }
          this.store.insertPendingApproval(approval)
          this.store.insertAuditLog({
            userId: job.userId,
            intentName: 'AskAgentIntent',
            agentId: job.agentId,
            workspaceId: job.workspaceId,
            jobId,
            action: 'midrun_approval_requested',
            securityMode,
            outcome: 'needs_approval',
            detail: summary.slice(0, 500),
          })
          if (entry.notifyOnTerminal) {
            this.notifyTerminal(jobId, 'job.needs_approval', {
              approval,
            })
          }
          this.notifyWaiters(entry)
          break
        }
        case 'completed': {
          completeJob(event.rawText, event.spokenSummary)
          break
        }
        case 'error': {
          failJob(event.code, event.message)
          break
        }
      }
    }

    const timeoutTimer = setTimeout(() => {
      failJob(
        'JOB_TIMEOUT',
        `Job exceeded ${this.config.defaults.jobTimeoutMs} ms`,
      )
    }, this.config.defaults.jobTimeoutMs)

    const entry: ActiveRun = {
      handle: null,
      cancelRequested: false,
      timer: timeoutTimer,
      waiters: new Set(),
      progressListeners: new Set(),
      notifyOnTerminal: false,
      voiceSessionActive: false,
      lastVoicePollAt: null,
      detachedFromVoice: false,
      userId: job.userId,
      deviceId: job.deviceId,
      finalize,
    }
    this.activeRuns.set(jobId, entry)

    const runInput: RunInput = {
      runId: jobId,
      prompt: job.prompt,
      securityMode,
      timeoutMs: this.config.defaults.jobTimeoutMs,
    }
    if (workspacePath !== undefined) {
      runInput.cwd = workspacePath
    }
    if (job.externalSessionId !== null) {
      runInput.externalSessionId = job.externalSessionId
    }

    void (async () => {
      try {
        const handle = await driver.startRun(runInput, driverConfig, emit)
        entry.handle = handle
        if (entry.cancelRequested) {
          await handle.cancel().catch(() => undefined)
        }
      } catch (error) {
        failJob(
          error instanceof DriverError ? error.code : 'DRIVER_START_FAILED',
          (error as Error).message,
        )
      }
    })()

    const waitBudgetMs = params.waitBudgetMs ?? this.config.alexa.syncBudgetMs
    const waitOutcome = await this.raceJob(jobId, entry, waitBudgetMs)

    const base: AskBridgeResult = {
      outcome: 'pending',
      jobId,
      agentId: job.agentId,
      agentDisplayName,
      speechText: message(locale, 'pendingAck'),
    }
    if (job.workspaceId !== null) {
      base.workspaceId = job.workspaceId
    }
    if (params.workspaceDisplayName !== undefined) {
      base.workspaceDisplayName = params.workspaceDisplayName
    }

    const result = this.resultFromJob(jobId, locale, agentDisplayName, base)
    if (result.outcome === 'pending') {
      result.speechText = this.pendingSpeech(jobId, locale, agentDisplayName)
      entry.lastVoicePollAt = Date.now()
      if (waitOutcome === 'timeout') {
        entry.notifyOnTerminal = true
        entry.voiceSessionActive = true
        entry.detachedFromVoice = false
      }
    }
    return result
  }

  private async waitForActiveJob(
    entry: ActiveRun,
    job: JobRecord,
    locale: string,
    agentDisplayName: string,
    waitBudgetMs: number,
  ): Promise<AskBridgeResult> {
    // A new Alexa turn may deliver the result synchronously, so suppress any
    // notification inherited from the turn that returned the pending ack.
    entry.notifyOnTerminal = false
    const waitOutcome = await this.raceJob(job.id, entry, waitBudgetMs)
    const base: AskBridgeResult = {
      outcome: 'pending',
      jobId: job.id,
      agentId: job.agentId,
      agentDisplayName,
      speechText: message(locale, 'pendingAck'),
    }
    if (job.workspaceId !== null) {
      base.workspaceId = job.workspaceId
    }
    const result = this.resultFromJob(job.id, locale, agentDisplayName, base)
    if (result.outcome === 'pending') {
      entry.lastVoicePollAt = Date.now()
      if (waitOutcome === 'timeout') {
        entry.notifyOnTerminal = true
        entry.voiceSessionActive = true
        entry.detachedFromVoice = false
      }
    }
    return result
  }

  private resultFromJob(
    jobId: string,
    locale: string,
    agentDisplayName: string,
    base: AskBridgeResult,
  ): AskBridgeResult {
    const latest = this.store.getJob(jobId)
    if (latest === null) {
      return base
    }

    if (latest.status === 'completed') {
      return {
        ...base,
        outcome: 'completed',
        speechText: latest.spokenResult ?? message(locale, 'completedFallback'),
      }
    }
    if (latest.status === 'failed') {
      return {
        ...base,
        outcome: 'error',
        errorCode: latest.errorCode ?? 'JOB_FAILED',
        speechText:
          latest.errorCode === 'READ_ONLY_WRITE_DENIED'
            ? this.readOnlyDeniedSpeech(latest, locale)
            : errorSpeech(locale, latest.errorCode ?? 'JOB_FAILED'),
      }
    }
    if (latest.status === 'cancelled') {
      return {
        ...base,
        outcome: 'error',
        errorCode: latest.errorCode ?? 'JOB_CANCELLED',
        speechText: this.cancelledSpeech(latest, locale),
      }
    }
    if (latest.status === 'needs_approval') {
      const approval = this.store.findLatestPendingApprovalForJob(jobId)
      const result: AskBridgeResult = {
        ...base,
        outcome: 'needs_approval',
        speechText: message(locale, 'pinRequiredMidrun', {
          agent: agentDisplayName,
          summary: approval?.summary ?? latest.progressSummary ?? '',
        }),
      }
      if (approval !== null) {
        result.approvalId = approval.id
      }
      return result
    }
    return base
  }

  private raceJob(
    jobId: string,
    entry: ActiveRun,
    budgetMs: number,
  ): Promise<WaitOutcome> {
    const job = this.store.getJob(jobId)
    if (
      this.activeRuns.get(jobId) !== entry ||
      job === null ||
      (job.status !== 'queued' && job.status !== 'running')
    ) {
      return Promise.resolve('woke')
    }
    return new Promise<WaitOutcome>((resolve) => {
      let done = false
      const finish = (outcome: WaitOutcome): void => {
        if (done) {
          return
        }
        done = true
        clearTimeout(timer)
        entry.waiters.delete(wake)
        resolve(outcome)
      }
      const wake = (): void => finish('woke')
      const timer = setTimeout(() => finish('timeout'), Math.max(0, budgetMs))
      entry.waiters.add(wake)
    })
  }

  private notifyWaiters(entry: ActiveRun): void {
    for (const waiter of [...entry.waiters]) {
      waiter()
    }
  }

  private safeProgress(
    input: { onProgress?: AskBridgeInput['onProgress'] },
    info: { jobId: string; agentDisplayName: string; speechText: string },
  ): void {
    if (input.onProgress === undefined) {
      return
    }
    try {
      input.onProgress(info)
    } catch {
      // Progressive Response callbacks must never break a turn.
    }
  }

  private notifyProgress(jobId: string, speech: string): void {
    if (this.notifications === undefined) {
      return
    }
    try {
      const job = this.store.getJob(jobId)
      if (job === null) {
        return
      }
      const agentDisplayName =
        this.config.agents[job.agentId]?.displayName ?? job.agentId
      const workspaceDisplayName =
        job.workspaceId !== null
          ? (this.config.workspaces[job.workspaceId]?.displayName ?? null)
          : null
      this.notifications.notify({
        event: 'job.progress',
        job,
        locale: job.locale ?? this.config.alexa.defaultLocale,
        agentDisplayName,
        workspaceDisplayName,
        progressSummary: speech,
      })
    } catch {
      // Outbound delivery must never affect job state or the Alexa turn.
    }
  }

  private notifyTerminal(
    jobId: string,
    event: NotificationEventType,
    options: {
      approval?: PendingApprovalRecord
      error?: { code: string; message: string }
      resultText?: string
      rawResult?: string
    } = {},
  ): void {
    const notifications = this.notifications
    if (notifications === undefined) {
      return
    }
    try {
      const job = this.store.getJob(jobId)
      if (job === null) {
        return
      }
      const agentDisplayName =
        this.config.agents[job.agentId]?.displayName ?? job.agentId
      const workspaceDisplayName =
        job.workspaceId !== null
          ? (this.config.workspaces[job.workspaceId]?.displayName ?? null)
          : null
      const input: NotificationDispatchInput = {
        event,
        job,
        locale: job.locale ?? this.config.alexa.defaultLocale,
        agentDisplayName,
        workspaceDisplayName,
        ...(options.approval !== undefined
          ? { approval: options.approval }
          : {}),
        ...(options.error !== undefined ? { error: options.error } : {}),
        ...(options.resultText !== undefined
          ? { resultText: options.resultText }
          : {}),
        ...(options.rawResult !== undefined
          ? { rawResult: options.rawResult }
          : {}),
      }

      const entry = this.activeRuns.get(jobId)
      const now = Date.now()
      const recentPoll =
        entry !== undefined &&
        entry.lastVoicePollAt !== null &&
        now - entry.lastVoicePollAt <= VOICE_POLL_GRACE_MS
      const activeVoice =
        entry !== undefined &&
        !entry.detachedFromVoice &&
        (entry.voiceSessionActive || recentPoll)

      if (!activeVoice || !notifications.hasActiveVoiceConflict(job.deviceId)) {
        notifications.notify(input)
        return
      }

      const builtEvent = notifications.buildEvent(input)
      const conflictFilter = (channel: NotificationChannel): boolean =>
        channel.targetsActiveVoiceDevice?.(job.deviceId) === true
      notifications.notifyEvent(builtEvent, {
        filterChannel: (channel) => !conflictFilter(channel),
      })

      const existing = this.deferredTerminalNotifications.get(jobId)
      if (existing !== undefined) {
        clearTimeout(existing.timer)
      }
      const elapsed =
        entry.lastVoicePollAt !== null
          ? Math.max(0, now - entry.lastVoicePollAt)
          : 0
      const remaining = Math.max(0, VOICE_POLL_GRACE_MS - elapsed)
      const timer = setTimeout(() => {
        this.flushDeferredNotification(jobId)
      }, remaining)
      timer.unref?.()
      this.deferredTerminalNotifications.set(jobId, {
        userId: job.userId,
        deviceId: job.deviceId,
        event: builtEvent,
        options: { filterChannel: conflictFilter },
        timer,
      })
    } catch {
      // Outbound delivery must never affect job state or the Alexa turn.
    }
  }

  async switchContext(input: SwitchContextInput): Promise<SwitchContextResult> {
    const locale = input.locale || this.config.alexa.defaultLocale
    const resolution = this.resolver.resolveAndPersist({
      userId: input.userId,
      locale,
      ...(input.agentHint !== undefined ? { agentHint: input.agentHint } : {}),
      ...(input.workspaceHint !== undefined
        ? { workspaceHint: input.workspaceHint }
        : {}),
      ...(input.targetHint !== undefined
        ? { targetHint: input.targetHint }
        : {}),
    })
    if (!resolution.ok) {
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: 'SwitchContextIntent',
        agentId: null,
        workspaceId: null,
        action: 'switch_context',
        outcome: 'rejected',
        detail: formatSwitchFailureDetail(resolution.errorCode, input),
      })
      return {
        ok: false,
        errorCode: resolution.errorCode,
        ...(resolution.hintKind !== undefined
          ? { hintKind: resolution.hintKind }
          : {}),
        speechText: errorSpeech(locale, resolution.errorCode),
      }
    }

    const agentDisplayName = this.config.agents[resolution.agentId]?.displayName
    const workspaceDisplayName =
      resolution.workspaceId !== null
        ? this.config.workspaces[resolution.workspaceId]?.displayName
        : undefined
    const hasExistingSession = await this.hasExistingSession(
      input.userId,
      resolution.agentId,
      resolution.workspaceId ?? '',
    )
    const agentName = agentDisplayName ?? resolution.agentId
    let speechText: string
    if (
      resolution.usedWorkspaceDefaultAgent === true &&
      workspaceDisplayName !== undefined
    ) {
      speechText = hasExistingSession
        ? message(locale, 'contextSwitchedWorkspaceDefaultAskNewSession', {
            agent: agentName,
            workspace: workspaceDisplayName,
          })
        : message(locale, 'contextSwitchedWorkspaceDefaultLive', {
            agent: agentName,
            workspace: workspaceDisplayName,
          })
    } else if (hasExistingSession) {
      speechText = message(locale, 'contextSwitchedAskNewSession', {
        agent: agentName,
      })
    } else if (
      resolution.workspaceId !== null &&
      workspaceDisplayName !== undefined
    ) {
      speechText = message(locale, 'contextSwitchedWorkspaceLive', {
        agent: agentName,
        workspace: workspaceDisplayName,
      })
    } else {
      speechText = message(locale, 'contextSwitchedLive', {
        agent: agentName,
      })
    }

    this.store.insertAuditLog({
      userId: input.userId,
      intentName: 'SwitchContextIntent',
      agentId: resolution.agentId,
      workspaceId: resolution.workspaceId,
      action: 'switch_context',
      outcome: 'allowed',
      detail: null,
    })

    const result: SwitchContextResult = {
      ok: true,
      agentId: resolution.agentId,
      hasExistingSession,
      speechText,
    }
    if (agentDisplayName !== undefined) {
      result.agentDisplayName = agentDisplayName
    }
    if (resolution.workspaceId !== null) {
      result.workspaceId = resolution.workspaceId
    }
    if (workspaceDisplayName !== undefined) {
      result.workspaceDisplayName = workspaceDisplayName
    }
    return result
  }

  private describeProgress(
    job: JobRecord,
    locale: string,
    agentDisplayName: string,
  ): string {
    if (
      job.toolCallCount > 0 ||
      job.lastToolName !== null ||
      (job.lastProgressTarget !== null &&
        job.lastProgressTarget !== undefined) ||
      (job.progressSummary !== null && job.progressSummary.trim() !== '')
    ) {
      return formatToolProgressSpeech({
        locale,
        agentDisplayName,
        toolName: job.lastToolName,
        progressSummary: job.progressSummary,
        progressDetail: this.config.voice.progressDetail,
        target: job.lastProgressTarget,
        targetKind: job.lastProgressTargetKind,
        toolCallCount: job.toolCallCount,
      })
    }
    return message(locale, 'working')
  }

  private pendingSpeech(
    jobId: string,
    locale: string,
    agentDisplayName: string,
  ): string {
    const job = this.store.getJob(jobId)
    const hasProgress =
      job !== null &&
      (job.toolCallCount > 0 ||
        job.lastToolName !== null ||
        (job.lastProgressTarget !== null &&
          job.lastProgressTarget !== undefined))
    const base =
      hasProgress && job !== null
        ? this.describeProgress(job, locale, agentDisplayName)
        : message(locale, 'pendingAck')
    return withSentence(base, dialogMessage(locale, 'pendingContinuePrompt'))
  }

  /**
   * Cancellation speech keeps the specific reason (expired approval, PIN
   * lockout, admin rejection) while falling back to the generic message for a
   * user-requested cancel.
   */
  private cancelledSpeech(job: JobRecord, locale: string): string {
    switch (job.errorCode) {
      case 'APPROVAL_EXPIRED':
        return message(locale, 'approvalExpired')
      case 'APPROVAL_REJECTED':
        return message(locale, 'approvalRejected')
      case 'PIN_LOCKED_OUT':
        return message(locale, 'pinLockedOut')
      default:
        return message(locale, 'cancelled')
    }
  }

  /**
   * Workspace-aware speech for a failed `READ_ONLY_WRITE_DENIED` job. Only the
   * spoken text changes: the persisted error code, security mode and active
   * context remain untouched. The blocked action is reduced to a safe category
   * so raw commands, arguments, and filesystem paths are never spoken.
   */
  private readOnlyDeniedSpeech(job: JobRecord, locale: string): string {
    const category = classifyReadOnlyDeniedAction(job)
    if (job.workspaceId === null) {
      return message(locale, readOnlyDeniedMessageKey(category, 'none'))
    }
    const workspace = this.config.workspaces[job.workspaceId]
    if (workspace === undefined) {
      return message(locale, readOnlyDeniedMessageKey(category, 'none'))
    }
    const workspaceName = workspace.displayName.trim()
    if (workspaceName === '') {
      return message(locale, readOnlyDeniedMessageKey(category, 'none'))
    }
    const suggestion = suggestWritableWorkspace(
      this.config,
      job.agentId,
      job.workspaceId,
    )
    if (suggestion !== null) {
      return message(locale, readOnlyDeniedMessageKey(category, 'suggest'), {
        workspace: workspaceName,
        suggestion: suggestion.spokenName,
      })
    }
    return message(locale, readOnlyDeniedMessageKey(category, 'workspace'), {
      workspace: workspaceName,
    })
  }

  async waitForStatus(input: WaitStatusInput): Promise<JobStatusResult> {
    const locale = input.locale || this.config.alexa.defaultLocale
    const job = this.resolveJob(input.userId, input.jobId)
    if (job === null) {
      return await this.getStatus(input.userId, locale, input.jobId)
    }
    if (
      isTerminal(job.status) ||
      job.status === 'needs_approval' ||
      (job.status !== 'queued' && job.status !== 'running')
    ) {
      return await this.getStatus(input.userId, locale, job.id)
    }
    const entry = this.activeRuns.get(job.id)
    if (entry === undefined) {
      return await this.getStatus(input.userId, locale, job.id)
    }
    const agentDisplayName =
      this.config.agents[job.agentId]?.displayName ?? job.agentId
    const listener: ProgressListener | undefined =
      input.onProgress === undefined
        ? undefined
        : (info): void => {
            this.safeProgress(input, info)
          }
    entry.notifyOnTerminal = false
    entry.detachedFromVoice = false
    if (listener !== undefined) {
      entry.progressListeners.add(listener)
    }
    entry.lastVoicePollAt = Date.now()
    let waitOutcome: WaitOutcome
    try {
      waitOutcome = await this.raceJob(
        job.id,
        entry,
        input.waitBudgetMs ?? this.config.alexa.syncBudgetMs,
      )
    } finally {
      if (listener !== undefined) {
        entry.progressListeners.delete(listener)
      }
      entry.lastVoicePollAt = Date.now()
    }

    const latest = this.store.getJob(job.id)
    if (latest === null) {
      return {
        found: false,
        jobId: job.id,
        speechText: message(locale, 'jobNotFound'),
      }
    }
    if (isTerminal(latest.status) || latest.status === 'needs_approval') {
      entry.notifyOnTerminal = false
      return await this.getStatus(input.userId, locale, job.id)
    }

    if (waitOutcome === 'timeout') {
      entry.notifyOnTerminal = true
      entry.voiceSessionActive = true
      entry.lastVoicePollAt = Date.now()
      entry.detachedFromVoice = false
    }
    const speechText = withSentence(
      this.describeProgress(latest, locale, agentDisplayName),
      dialogMessage(locale, 'pendingContinuePrompt'),
    )
    const result: JobStatusResult = {
      found: true,
      jobId: latest.id,
      status: latest.status,
      agentDisplayName,
      speechText,
    }
    const progressSummary =
      latest.progressSummary ?? latest.lastToolName ?? undefined
    if (progressSummary !== undefined && progressSummary !== null) {
      result.progressSummary = progressSummary
    }
    return result
  }

  async getStatus(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobStatusResult> {
    const effectiveLocale = locale || this.config.alexa.defaultLocale
    const job = this.resolveJob(userId, jobId)
    if (job === null) {
      return {
        found: false,
        speechText:
          jobId !== undefined
            ? message(effectiveLocale, 'jobNotFound')
            : message(effectiveLocale, 'noJob'),
      }
    }

    if (isTerminal(job.status) || job.status === 'needs_approval') {
      this.cancelDeferredNotification(job.id)
    }

    const result: JobStatusResult = {
      found: true,
      jobId: job.id,
      status: job.status,
      speechText: '',
    }
    const agentDisplayName = this.config.agents[job.agentId]?.displayName
    if (agentDisplayName !== undefined) {
      result.agentDisplayName = agentDisplayName
    }
    if (job.progressSummary !== null) {
      result.progressSummary = job.progressSummary
    } else if (job.lastToolName !== null) {
      result.progressSummary = job.lastToolName
    }

    switch (job.status) {
      case 'needs_approval': {
        result.speechText = message(effectiveLocale, 'statusNeedsApproval', {
          agent: agentDisplayName ?? job.agentId,
        })
        break
      }
      case 'queued':
      case 'running': {
        result.speechText = this.describeProgress(
          job,
          effectiveLocale,
          agentDisplayName ?? job.agentId,
        )
        break
      }
      case 'completed': {
        result.speechText =
          job.spokenResult ?? message(effectiveLocale, 'completedFallback')
        break
      }
      case 'failed': {
        result.speechText =
          job.errorCode === 'READ_ONLY_WRITE_DENIED'
            ? this.readOnlyDeniedSpeech(job, effectiveLocale)
            : job.errorCode !== null
              ? errorSpeech(effectiveLocale, job.errorCode)
              : message(effectiveLocale, 'failed')
        break
      }
      case 'cancelled': {
        result.speechText = this.cancelledSpeech(job, effectiveLocale)
        break
      }
    }

    return result
  }

  async getResult(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobStatusResult> {
    const effectiveLocale = locale || this.config.alexa.defaultLocale
    const job = this.resolveJob(userId, jobId)
    if (job === null) {
      return {
        found: false,
        speechText:
          jobId !== undefined
            ? message(effectiveLocale, 'jobNotFound')
            : message(effectiveLocale, 'noJob'),
      }
    }

    if (isTerminal(job.status) || job.status === 'needs_approval') {
      this.cancelDeferredNotification(job.id)
    }

    const agentDisplayName = this.config.agents[job.agentId]?.displayName
    const agentName = agentDisplayName ?? job.agentId

    if (job.status === 'completed') {
      return {
        found: true,
        jobId: job.id,
        status: job.status,
        speechText:
          job.spokenResult ?? message(effectiveLocale, 'completedFallback'),
        ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
        ...(job.progressSummary !== null
          ? { progressSummary: job.progressSummary }
          : {}),
      }
    }

    if (job.status === 'needs_approval') {
      return {
        found: true,
        jobId: job.id,
        status: job.status,
        speechText: message(effectiveLocale, 'statusNeedsApproval', {
          agent: agentName,
        }),
        ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
        ...(job.progressSummary !== null
          ? { progressSummary: job.progressSummary }
          : {}),
      }
    }

    if (job.status === 'queued' || job.status === 'running') {
      const narration = this.describeProgress(job, effectiveLocale, agentName)
      const separator = /[.!?]$/.test(narration) ? ' ' : '. '
      return {
        found: true,
        jobId: job.id,
        status: job.status,
        speechText: `${narration}${separator}${message(effectiveLocale, 'waitMoment')}`,
        ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
        ...(job.progressSummary !== null
          ? { progressSummary: job.progressSummary }
          : {}),
      }
    }

    return {
      found: true,
      jobId: job.id,
      status: job.status,
      speechText:
        job.status === 'cancelled'
          ? this.cancelledSpeech(job, effectiveLocale)
          : job.errorCode === 'READ_ONLY_WRITE_DENIED'
            ? this.readOnlyDeniedSpeech(job, effectiveLocale)
            : job.errorCode !== null
              ? errorSpeech(effectiveLocale, job.errorCode)
              : message(effectiveLocale, 'failed'),
      ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
    }
  }

  async cancel(
    userId: string,
    locale: string,
    jobId?: string,
  ): Promise<JobCancelResult> {
    const effectiveLocale = locale || this.config.alexa.defaultLocale
    const job =
      jobId !== undefined
        ? this.getOwnedJob(userId, jobId)
        : this.store.findLatestActiveJob(userId)

    if (job === null) {
      return {
        cancelled: false,
        speechText: message(effectiveLocale, 'nothingToCancel'),
        ...(jobId !== undefined ? { jobId } : {}),
      }
    }

    if (isTerminal(job.status)) {
      return {
        cancelled: false,
        jobId: job.id,
        speechText: message(effectiveLocale, 'nothingToCancel'),
      }
    }

    await this.cancelJobRecord(job, 'CancelIntent')
    return {
      cancelled: true,
      jobId: job.id,
      speechText: message(effectiveLocale, 'cancelDone'),
    }
  }

  async cancelJobById(
    jobId: string,
  ): Promise<{ found: boolean; cancelled: boolean }> {
    const job = this.store.getJob(jobId)
    if (job === null) {
      return { found: false, cancelled: false }
    }
    if (isTerminal(job.status)) {
      return { found: true, cancelled: false }
    }
    await this.cancelJobRecord(job, 'AdminApi')
    return { found: true, cancelled: true }
  }

  private async cancelJobWithCode(
    job: JobRecord,
    intentName: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    this.cancelDeferredNotification(job.id)
    const entry = this.activeRuns.get(job.id)
    const pending = this.store
      .listPendingApprovals({ status: 'pending', limit: 100 })
      .filter((approval) => approval.jobId === job.id)
    this.store.cancelPendingApprovalsForJob(job.id)
    if (entry !== undefined) {
      entry.cancelRequested = true
    }
    this.store.updateJob(job.id, {
      status: 'cancelled',
      errorCode,
      errorMessage,
      completedAt: nowIso(),
    })
    this.store.insertAuditLog({
      userId: job.userId,
      intentName,
      agentId: job.agentId,
      workspaceId: job.workspaceId,
      jobId: job.id,
      action: 'cancel',
      securityMode: job.securityMode,
      outcome: 'cancelled',
      detail: `${errorCode}: ${errorMessage}`.slice(0, 500),
    })
    if (entry !== undefined) {
      entry.finalize()
      if (entry.handle !== null) {
        if (entry.handle.respondApproval !== undefined) {
          for (const approval of pending) {
            if (approval.driverApprovalId !== null) {
              void entry.handle
                .respondApproval(approval.driverApprovalId, false)
                .catch(() => undefined)
            }
          }
        }
        await entry.handle.cancel().catch(() => undefined)
      }
    }
  }

  private async cancelJobRecord(
    job: JobRecord,
    intentName: string,
  ): Promise<void> {
    this.cancelDeferredNotification(job.id)
    const entry = this.activeRuns.get(job.id)
    const pending = this.store
      .listPendingApprovals({ status: 'pending', limit: 100 })
      .filter((approval) => approval.jobId === job.id)
    this.store.cancelPendingApprovalsForJob(job.id)
    if (entry !== undefined) {
      entry.cancelRequested = true
    }
    this.store.updateJob(job.id, {
      status: 'cancelled',
      completedAt: nowIso(),
    })
    this.store.insertAuditLog({
      userId: job.userId,
      intentName,
      agentId: job.agentId,
      workspaceId: job.workspaceId,
      jobId: job.id,
      action: 'cancel',
      securityMode: job.securityMode,
      outcome: 'cancelled',
      detail: null,
    })
    if (entry !== undefined) {
      entry.finalize()
      if (entry.handle !== null) {
        if (entry.handle.respondApproval !== undefined) {
          for (const approval of pending) {
            if (approval.driverApprovalId !== null) {
              void entry.handle
                .respondApproval(approval.driverApprovalId, false)
                .catch(() => undefined)
            }
          }
        }
        await entry.handle.cancel().catch(() => undefined)
      }
    }
  }

  async shutdown(): Promise<void> {
    for (const deferred of this.deferredTerminalNotifications.values()) {
      clearTimeout(deferred.timer)
    }
    this.deferredTerminalNotifications.clear()
    const entries = [...this.activeRuns.entries()]
    for (const [jobId, entry] of entries) {
      entry.cancelRequested = true
      const pending = this.store
        .listPendingApprovals({ status: 'pending', limit: 100 })
        .filter((approval) => approval.jobId === jobId)
      this.store.cancelPendingApprovalsForJob(jobId)

      // Persist the cancelled state before resolving the completion waiter or
      // awaiting driver cancellation: a pending ask() must observe
      // JOB_CANCELLED, never a stale running/pending state.
      const job = this.store.getJob(jobId)
      if (job !== null && !isTerminal(job.status)) {
        this.store.updateJob(jobId, {
          status: 'cancelled',
          completedAt: nowIso(),
        })
        this.store.insertAuditLog({
          userId: job.userId,
          intentName: 'Shutdown',
          agentId: job.agentId,
          workspaceId: job.workspaceId,
          jobId,
          action: 'shutdown',
          securityMode: job.securityMode,
          outcome: 'cancelled',
          detail: null,
        })
      }

      entry.finalize()
      if (entry.handle !== null) {
        if (entry.handle.respondApproval !== undefined) {
          for (const approval of pending) {
            if (approval.driverApprovalId !== null) {
              void entry.handle
                .respondApproval(approval.driverApprovalId, false)
                .catch(() => undefined)
            }
          }
        }
        await entry.handle.cancel().catch(() => undefined)
      }
    }
    this.activeRuns.clear()
    try {
      await this.registry.shutdown?.()
    } catch {
      // Driver shutdown must not prevent the daemon from stopping.
    }
  }

  countActiveJobs(): number {
    return this.store.countActiveJobs()
  }

  /**
   * Loads the stored agent session and applies the optional lazy TTL. An
   * expired (or unparsable) timestamp is treated as stale, deleted, and the
   * next ask creates a new agent session. No background timers are involved.
   */
  private async resolveExternalSessionId(
    userId: string,
    agentId: string,
    workspaceId: string,
    options: { touch?: boolean } = {},
  ): Promise<string | null> {
    const session = this.store.getSessionRecord(userId, agentId, workspaceId)
    if (session === null) {
      return null
    }

    const ttlMs = this.config.sessions.ttlMs
    if (ttlMs > 0) {
      const updatedAt = Date.parse(session.updatedAt)
      if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > ttlMs) {
        this.store.clearUserSession(userId, agentId, workspaceId)
        await this.disposeSession(session.externalSessionId)
        return null
      }
      if (options.touch !== false) {
        // Using a session counts as activity: refresh the TTL timestamp.
        this.store.upsertSession(
          userId,
          agentId,
          workspaceId,
          session.externalSessionId,
        )
      }
    }

    return session.externalSessionId
  }

  private async hasExistingSession(
    userId: string,
    agentId: string,
    workspaceId: string,
  ): Promise<boolean> {
    return (
      (await this.resolveExternalSessionId(userId, agentId, workspaceId, {
        touch: false,
      })) !== null
    )
  }

  private resolveJob(userId: string, jobId?: string): JobRecord | null {
    if (jobId !== undefined) {
      return this.getOwnedJob(userId, jobId)
    }
    const context = this.store.getUserContext(userId)
    if (context?.lastJobId === null || context?.lastJobId === undefined) {
      return null
    }
    return this.getOwnedJob(userId, context.lastJobId)
  }

  private getOwnedJob(userId: string, jobId: string): JobRecord | null {
    const job = this.store.getJob(jobId)
    return job !== null && job.userId === userId ? job : null
  }
}
