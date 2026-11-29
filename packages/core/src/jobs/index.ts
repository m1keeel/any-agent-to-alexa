import { randomUUID } from "node:crypto";
import type { BridgeConfig } from "../config/index.js";
import type {
  AgentDriver,
  AgentHintParseResult,
  AskBridgeInput,
  AskBridgeResult,
  BridgeGateway,
  ConversationResetResult,
  DriverRegistryPort,
  JobCancelResult,
  JobRecord,
  JobStatus,
  JobStatusResult,
  NormalizedEvent,
  RunHandle,
  RunInput,
  SecurityMode,
  SwitchContextInput,
  SwitchContextResult,
} from "../contracts/index.js";
import { DriverError } from "../errors.js";
import { PolicyEngine } from "../policy/index.js";
import { AgentWorkspaceResolver } from "../router/index.js";
import { extractAgentHint } from "../router/agent-hint.js";
import type { SqliteStore } from "../storage/index.js";
import { VoiceFormatter } from "../voice/index.js";
import { message } from "../voice/messages.js";

export interface JobManagerOptions {
  config: BridgeConfig;
  store: SqliteStore;
  resolver: AgentWorkspaceResolver;
  registry: DriverRegistryPort;
  policy?: PolicyEngine;
  voiceFormatter?: VoiceFormatter;
}

interface ActiveRun {
  handle: RunHandle | null;
  cancelRequested: boolean;
  timer: NodeJS.Timeout;
  /** Stops accepting driver events, clears the timeout and resolves the waiter. */
  finalize: () => void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function errorSpeech(locale: string, code: string): string {
  switch (code) {
    case "AGENT_NOT_FOUND":
      return message(locale, "agentNotFound");
    case "WORKSPACE_NOT_FOUND":
      return message(locale, "workspaceNotFound");
    case "AMBIGUOUS_MATCH":
      return message(locale, "ambiguous");
    case "AGENT_NOT_SPECIFIED":
      return message(locale, "agentNotSpecified");
    case "POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1":
      return message(locale, "policyConfirmWrite");
    case "DRIVER_NOT_FOUND":
      return message(locale, "driverNotFound");
    case "DRIVER_START_FAILED":
      return message(locale, "driverStartFailed");
    case "JOB_TIMEOUT":
      return message(locale, "jobTimeout");
    case "APPROVAL_REQUIRED_UNSUPPORTED_IN_PHASE1":
      return message(locale, "approvalUnsupported");
    case "OPENCODE_VERSION_UNSUPPORTED":
      return message(locale, "opencodeVersionUnsupported");
    case "OPENCODE_VERSION_MISMATCH":
      return message(locale, "opencodeVersionMismatch");
    case "OPENCODE_TRANSPORT_MISMATCH":
      return message(locale, "opencodeTransportMismatch");
    case "OPENCODE_BINARY_NOT_FOUND":
      return message(locale, "opencodeBinaryNotFound");
    case "OPENCODE_HTTP_AUTH_FAILED":
      return message(locale, "opencodeHttpAuthFailed");
    case "OPENCODE_PROVIDER_LIMIT":
      return message(locale, "opencodeProviderLimit");
    case "OPENCODE_FREE_MODEL_REFUSED":
      return message(locale, "opencodeFreeModelRefused");
    default:
      return message(locale, "genericError");
  }
}

function isTerminal(status: JobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Coordinates routing, policy, persistence and drivers, implementing the
 * Wait-with-Budget contract: answers inside the sync budget are spoken in the
 * same Alexa turn, everything else keeps running in the background.
 */
export class JobManager implements BridgeGateway {
  private readonly config: BridgeConfig;
  private readonly store: SqliteStore;
  private readonly resolver: AgentWorkspaceResolver;
  private readonly registry: DriverRegistryPort;
  private readonly policy: PolicyEngine;
  private readonly voice: VoiceFormatter;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(options: JobManagerOptions) {
    this.config = options.config;
    this.store = options.store;
    this.resolver = options.resolver;
    this.registry = options.registry;
    this.policy = options.policy ?? new PolicyEngine(options.config);
    this.voice = options.voiceFormatter ?? new VoiceFormatter(options.config.voice);
  }

  // -------------------------------------------------------------------------
  // Ask
  // -------------------------------------------------------------------------

  async ask(input: AskBridgeInput): Promise<AskBridgeResult> {
    const locale = input.locale || this.config.alexa.defaultLocale;
    const query = input.query.trim();
    if (query === "") {
      return {
        outcome: "error",
        errorCode: "EMPTY_QUERY",
        speechText: message(locale, "genericError"),
      };
    }

    const resolution = this.resolver.resolveAndPersist({
      userId: input.userId,
      ...(input.agentHint !== undefined ? { agentHint: input.agentHint } : {}),
      ...(input.workspaceHint !== undefined ? { workspaceHint: input.workspaceHint } : {}),
    });
    if (!resolution.ok) {
      return {
        outcome: "error",
        errorCode: resolution.errorCode,
        speechText: errorSpeech(locale, resolution.errorCode),
      };
    }

    const agentId = resolution.agentId;
    const workspaceId = resolution.workspaceId;
    const agent = this.config.agents[agentId];
    if (agent === undefined) {
      return {
        outcome: "error",
        errorCode: "AGENT_NOT_FOUND",
        speechText: errorSpeech(locale, "AGENT_NOT_FOUND"),
      };
    }
    const agentDisplayName = agent.displayName;
    const workspaceDisplayName =
      workspaceId !== null ? this.config.workspaces[workspaceId]?.displayName : undefined;

    // Max one active job per (userId, agentId).
    const activeJob = this.store.findActiveJob(input.userId, agentId);
    if (activeJob !== null) {
      const result: AskBridgeResult = {
        outcome: "already_running",
        jobId: activeJob.id,
        agentId,
        agentDisplayName,
        speechText: message(locale, "alreadyRunning"),
      };
      if (workspaceId !== null) {
        result.workspaceId = workspaceId;
      }
      if (workspaceDisplayName !== undefined) {
        result.workspaceDisplayName = workspaceDisplayName;
      }
      return result;
    }

    // Policy gate: confirm-write is fail-closed in Phase 1.
    const securityMode = this.policy.resolve(agentId, workspaceId);
    if (!this.policy.isAllowed(securityMode)) {
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: "AskAgentIntent",
        agentId,
        workspaceId,
        action: "ask",
        securityMode,
        outcome: "denied",
        detail: "POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1",
      });
      return {
        outcome: "rejected",
        errorCode: "POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1",
        agentId,
        agentDisplayName,
        speechText: message(locale, "policyConfirmWrite"),
      };
    }

    const jobId = randomUUID();
    const createdAt = nowIso();
    const externalSessionId = this.resolveExternalSessionId(
      input.userId,
      agentId,
      workspaceId ?? ""
    );
    const prompt = this.config.voice.includePromptHint
      ? this.voice.buildPrompt(query, locale)
      : query;

    const job: JobRecord = {
      id: jobId,
      userId: input.userId,
      agentId,
      workspaceId,
      externalSessionId,
      prompt,
      securityMode,
      status: "queued",
      progressSummary: null,
      lastToolName: null,
      rawResult: null,
      spokenResult: null,
      errorCode: null,
      errorMessage: null,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
    };
    this.store.insertJob(job);
    this.store.upsertUserContext(input.userId, { lastJobId: jobId });
    this.store.insertAuditLog({
      userId: input.userId,
      intentName: "AskAgentIntent",
      agentId,
      workspaceId,
      jobId,
      action: "job_created",
      securityMode,
      outcome: "allowed",
      detail: query.slice(0, 500),
    });

    const driver = this.registry.getDriver(agent.driver, agent.driverConfig);
    if (driver === undefined) {
      this.store.updateJob(jobId, {
        status: "failed",
        errorCode: "DRIVER_NOT_FOUND",
        errorMessage: `Driver "${agent.driver}" is not registered`,
        completedAt: nowIso(),
      });
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: "AskAgentIntent",
        agentId,
        workspaceId,
        jobId,
        action: "job_failed",
        securityMode,
        outcome: "failed",
        detail: "DRIVER_NOT_FOUND",
      });
      return {
        outcome: "error",
        jobId,
        errorCode: "DRIVER_NOT_FOUND",
        agentId,
        agentDisplayName,
        speechText: errorSpeech(locale, "DRIVER_NOT_FOUND"),
      };
    }

    const result = await this.startAndWait({
      jobId,
      input,
      locale,
      query,
      agentId,
      agentDisplayName,
      workspaceId,
      ...(workspaceDisplayName !== undefined ? { workspaceDisplayName } : {}),
      securityMode,
      driver,
      driverConfig: agent.driverConfig,
      externalSessionId,
      prompt,
    });
    return result;
  }

  /**
   * Parses a raw voice transcript using the enabled agents from config. The
   * returned prompt never contains the consumed agent name, so drivers never
   * receive "Claude, ..." as part of the request.
   */
  parseAgentPrompt(transcript: string): AgentHintParseResult {
    // Include disabled agents on purpose: if the user explicitly names one,
    // the resolver must fail closed with AGENT_NOT_FOUND instead of silently
    // routing the request to the active/default agent.
    const entities = Object.entries(this.config.agents).map(([id, agent]) => ({
      id,
      displayName: agent.displayName,
      aliases: agent.aliases,
    }));
    return extractAgentHint(transcript, entities);
  }

  /**
   * Starts a fresh Alexa conversation. Agent sessions are cleared only when
   * `sessions.resetOnLaunch` is enabled; `lastJobId` is always preserved so
   * `ResultIntent` can still read the previous answer after re-opening.
   */
  async startConversation(userId: string): Promise<ConversationResetResult> {
    if (!this.config.sessions.resetOnLaunch) {
      return { sessionsCleared: 0, lastJobCleared: false };
    }
    return {
      sessionsCleared: this.store.clearSessionsForUser(userId),
      lastJobCleared: false,
    };
  }

  /**
   * Explicitly forgets the current agent conversation and the pointer to the
   * last job. Jobs and their stored results are intentionally preserved.
   */
  async newConversation(userId: string): Promise<ConversationResetResult> {
    return {
      sessionsCleared: this.store.clearSessionsForUser(userId),
      lastJobCleared: this.store.clearLastJob(userId),
    };
  }

  private async startAndWait(params: {
    jobId: string;
    input: AskBridgeInput;
    locale: string;
    query: string;
    agentId: string;
    agentDisplayName: string;
    workspaceId: string | null;
    workspaceDisplayName?: string;
    securityMode: SecurityMode;
    driver: AgentDriver;
    driverConfig: Record<string, unknown>;
    externalSessionId: string | null;
    prompt: string;
  }): Promise<AskBridgeResult> {
    const {
      jobId,
      input,
      locale,
      agentId,
      agentDisplayName,
      workspaceId,
      securityMode,
      driver,
      driverConfig,
      externalSessionId,
      prompt,
    } = params;

    this.store.updateJob(jobId, { status: "running" });

    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    let settled = false;

    const finalize = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      this.activeRuns.delete(jobId);
      resolveCompletion();
    };

    const failJob = (code: string, detail: string): void => {
      if (settled) {
        return;
      }
      this.store.updateJob(jobId, {
        status: "failed",
        errorCode: code,
        errorMessage: detail,
        completedAt: nowIso(),
      });
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: "AskAgentIntent",
        agentId,
        workspaceId,
        jobId,
        action: "job_failed",
        securityMode,
        outcome: "failed",
        detail: `${code}: ${detail}`.slice(0, 500),
      });
      const active = this.activeRuns.get(jobId);
      if (active !== undefined) {
        active.cancelRequested = true;
        if (active.handle !== null) {
          void active.handle.cancel().catch(() => undefined);
        }
      }
      finalize();
    };

    const completeJob = (rawText: string, spokenSummary?: string): void => {
      if (settled) {
        return;
      }
      const spokenResult = this.voice.formatForSpeech(rawText, spokenSummary, locale);
      this.store.updateJob(jobId, {
        status: "completed",
        rawResult: rawText,
        spokenResult,
        completedAt: nowIso(),
      });
      this.store.insertAuditLog({
        userId: input.userId,
        intentName: "AskAgentIntent",
        agentId,
        workspaceId,
        jobId,
        action: "job_completed",
        securityMode,
        outcome: "completed",
        detail: null,
      });
      finalize();
    };

    const emit = (event: NormalizedEvent): void => {
      if (settled) {
        return;
      }
      switch (event.type) {
        case "session_bound": {
          this.store.upsertSession(
            input.userId,
            agentId,
            workspaceId ?? "",
            event.externalSessionId
          );
          this.store.updateJobSessionId(jobId, event.externalSessionId);
          break;
        }
        case "progress": {
          this.store.updateJobProgress(jobId, event.summary, event.toolName);
          break;
        }
        case "needs_approval": {
          // Phase 1 has no verbal PIN gate: fail closed and stop the run.
          failJob(
            "APPROVAL_REQUIRED_UNSUPPORTED_IN_PHASE1",
            `Approval requested: ${event.summary}`
          );
          break;
        }
        case "completed": {
          completeJob(event.rawText, event.spokenSummary);
          break;
        }
        case "error": {
          failJob(event.code, event.message);
          break;
        }
      }
    };

    const timeoutTimer = setTimeout(() => {
      failJob("JOB_TIMEOUT", `Job exceeded ${this.config.defaults.jobTimeoutMs} ms`);
    }, this.config.defaults.jobTimeoutMs);

    const entry: ActiveRun = {
      handle: null,
      cancelRequested: false,
      timer: timeoutTimer,
      finalize,
    };
    this.activeRuns.set(jobId, entry);

    const workspacePath =
      workspaceId !== null ? this.config.workspaces[workspaceId]?.path : undefined;
    const runInput: RunInput = {
      runId: jobId,
      prompt,
      securityMode,
      timeoutMs: this.config.defaults.jobTimeoutMs,
    };
    if (workspacePath !== undefined) {
      runInput.cwd = workspacePath;
    }
    if (externalSessionId !== null) {
      runInput.externalSessionId = externalSessionId;
    }

    void (async () => {
      try {
        const handle = await driver.startRun(runInput, driverConfig, emit);
        entry.handle = handle;
        if (entry.cancelRequested) {
          await handle.cancel().catch(() => undefined);
        }
      } catch (error) {
        // Preserve typed driver errors (OpenCode version/transport/config) so
        // the job stores a stable code and Alexa can speak a localized,
        // actionable message instead of a generic start failure.
        failJob(
          error instanceof DriverError ? error.code : "DRIVER_START_FAILED",
          (error as Error).message
        );
      }
    })();

    const budgetOutcome = await new Promise<"settled" | "timeout">((resolve) => {
      const budgetTimer = setTimeout(() => resolve("timeout"), this.config.alexa.syncBudgetMs);
      completion.then(() => {
        clearTimeout(budgetTimer);
        resolve("settled");
      });
    });

    const latest = this.store.getJob(jobId);
    const base: AskBridgeResult = {
      outcome: "pending",
      jobId,
      agentId,
      agentDisplayName,
      speechText: message(locale, "pendingAck"),
    };
    if (workspaceId !== null) {
      base.workspaceId = workspaceId;
    }
    if (params.workspaceDisplayName !== undefined) {
      base.workspaceDisplayName = params.workspaceDisplayName;
    }

    if (budgetOutcome === "settled" && latest !== null) {
      if (latest.status === "completed") {
        return {
          ...base,
          outcome: "completed",
          speechText: latest.spokenResult ?? message(locale, "completedFallback"),
        };
      }
      if (latest.status === "failed") {
        return {
          ...base,
          outcome: "error",
          errorCode: latest.errorCode ?? "JOB_FAILED",
          speechText: errorSpeech(locale, latest.errorCode ?? "JOB_FAILED"),
        };
      }
      if (latest.status === "cancelled") {
        return {
          ...base,
          outcome: "error",
          errorCode: "JOB_CANCELLED",
          speechText: message(locale, "cancelled"),
        };
      }
    }

    return base;
  }

  // -------------------------------------------------------------------------
  // Context switching
  // -------------------------------------------------------------------------

  async switchContext(input: SwitchContextInput): Promise<SwitchContextResult> {
    const locale = input.locale || this.config.alexa.defaultLocale;
    const resolution = this.resolver.resolveAndPersist({
      userId: input.userId,
      ...(input.agentHint !== undefined ? { agentHint: input.agentHint } : {}),
      ...(input.workspaceHint !== undefined ? { workspaceHint: input.workspaceHint } : {}),
    });
    if (!resolution.ok) {
      return {
        ok: false,
        errorCode: resolution.errorCode,
        speechText: errorSpeech(locale, resolution.errorCode),
      };
    }

    const agentDisplayName = this.config.agents[resolution.agentId]?.displayName;
    const workspaceDisplayName =
      resolution.workspaceId !== null
        ? this.config.workspaces[resolution.workspaceId]?.displayName
        : undefined;
    const speechText =
      resolution.workspaceId !== null && workspaceDisplayName !== undefined
        ? message(locale, "contextSwitchedWorkspace", {
            agent: agentDisplayName ?? resolution.agentId,
            workspace: workspaceDisplayName,
          })
        : message(locale, "contextSwitched", {
            agent: agentDisplayName ?? resolution.agentId,
          });

    this.store.insertAuditLog({
      userId: input.userId,
      intentName: "SwitchContextIntent",
      agentId: resolution.agentId,
      workspaceId: resolution.workspaceId,
      action: "switch_context",
      outcome: "allowed",
      detail: null,
    });

    const result: SwitchContextResult = {
      ok: true,
      agentId: resolution.agentId,
      speechText,
    };
    if (agentDisplayName !== undefined) {
      result.agentDisplayName = agentDisplayName;
    }
    if (resolution.workspaceId !== null) {
      result.workspaceId = resolution.workspaceId;
    }
    if (workspaceDisplayName !== undefined) {
      result.workspaceDisplayName = workspaceDisplayName;
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Status / result
  // -------------------------------------------------------------------------

  async getStatus(userId: string, locale: string, jobId?: string): Promise<JobStatusResult> {
    const job = this.resolveJob(userId, jobId);
    if (job === null) {
      return {
        found: false,
        speechText: jobId !== undefined ? message(locale, "jobNotFound") : message(locale, "noJob"),
      };
    }

    const result: JobStatusResult = {
      found: true,
      jobId: job.id,
      status: job.status,
      speechText: "",
    };
    const agentDisplayName = this.config.agents[job.agentId]?.displayName;
    if (agentDisplayName !== undefined) {
      result.agentDisplayName = agentDisplayName;
    }
    if (job.progressSummary !== null) {
      result.progressSummary = job.progressSummary;
    }

    switch (job.status) {
      case "queued":
      case "running":
      case "needs_approval": {
        result.speechText =
          job.progressSummary !== null && job.progressSummary.trim() !== ""
            ? job.progressSummary
            : message(locale, "working");
        break;
      }
      case "completed": {
        result.speechText = job.spokenResult ?? message(locale, "completedFallback");
        break;
      }
      case "failed": {
        result.speechText =
          job.errorCode !== null
            ? errorSpeech(locale, job.errorCode)
            : message(locale, "failed");
        break;
      }
      case "cancelled": {
        result.speechText = message(locale, "cancelled");
        break;
      }
    }

    return result;
  }

  async getResult(userId: string, locale: string, jobId?: string): Promise<JobStatusResult> {
    const job = this.resolveJob(userId, jobId);
    if (job === null) {
      return {
        found: false,
        speechText: jobId !== undefined ? message(locale, "jobNotFound") : message(locale, "noJob"),
      };
    }

    if (job.status === "completed") {
      return {
        found: true,
        jobId: job.id,
        status: job.status,
        speechText: job.spokenResult ?? message(locale, "completedFallback"),
        ...(this.config.agents[job.agentId]?.displayName !== undefined
          ? { agentDisplayName: this.config.agents[job.agentId]!.displayName }
          : {}),
        ...(job.progressSummary !== null ? { progressSummary: job.progressSummary } : {}),
      };
    }

    if (job.status === "queued" || job.status === "running" || job.status === "needs_approval") {
      const prefix =
        job.progressSummary !== null && job.progressSummary.trim() !== ""
          ? `${job.progressSummary} `
          : `${message(locale, "working")} `;
      return {
        found: true,
        jobId: job.id,
        status: job.status,
        speechText: `${prefix}${message(locale, "waitMoment")}`,
        ...(this.config.agents[job.agentId]?.displayName !== undefined
          ? { agentDisplayName: this.config.agents[job.agentId]!.displayName }
          : {}),
        ...(job.progressSummary !== null ? { progressSummary: job.progressSummary } : {}),
      };
    }

    return {
      found: true,
      jobId: job.id,
      status: job.status,
      speechText:
        job.status === "cancelled"
          ? message(locale, "cancelled")
          : job.errorCode !== null
            ? errorSpeech(locale, job.errorCode)
            : message(locale, "failed"),
      ...(this.config.agents[job.agentId]?.displayName !== undefined
        ? { agentDisplayName: this.config.agents[job.agentId]!.displayName }
        : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Cancel / shutdown
  // -------------------------------------------------------------------------

  async cancel(userId: string, locale: string, jobId?: string): Promise<JobCancelResult> {
    const job =
      jobId !== undefined ? this.getOwnedJob(userId, jobId) : this.store.findLatestActiveJob(userId);

    if (job === null) {
      return {
        cancelled: false,
        speechText: message(locale, "nothingToCancel"),
        ...(jobId !== undefined ? { jobId } : {}),
      };
    }

    if (isTerminal(job.status)) {
      return {
        cancelled: false,
        jobId: job.id,
        speechText: message(locale, "nothingToCancel"),
      };
    }

    await this.cancelJobRecord(job, "CancelIntent");
    return {
      cancelled: true,
      jobId: job.id,
      speechText: message(locale, "cancelDone"),
    };
  }

  async cancelJobById(jobId: string): Promise<{ found: boolean; cancelled: boolean }> {
    const job = this.store.getJob(jobId);
    if (job === null) {
      return { found: false, cancelled: false };
    }
    if (isTerminal(job.status)) {
      return { found: true, cancelled: false };
    }
    await this.cancelJobRecord(job, "AdminApi");
    return { found: true, cancelled: true };
  }

  private async cancelJobRecord(job: JobRecord, intentName: string): Promise<void> {
    const entry = this.activeRuns.get(job.id);
    if (entry !== undefined) {
      entry.cancelRequested = true;
      entry.finalize();
    }
    this.store.updateJob(job.id, {
      status: "cancelled",
      completedAt: nowIso(),
    });
    this.store.insertAuditLog({
      userId: job.userId,
      intentName,
      agentId: job.agentId,
      workspaceId: job.workspaceId,
      jobId: job.id,
      action: "cancel",
      securityMode: job.securityMode,
      outcome: "cancelled",
      detail: null,
    });
    if (entry !== undefined && entry.handle !== null) {
      await entry.handle.cancel().catch(() => undefined);
    }
  }

  async shutdown(): Promise<void> {
    const entries = [...this.activeRuns.entries()];
    for (const [jobId, entry] of entries) {
      entry.cancelRequested = true;

      // Persist the cancelled state before resolving the completion waiter or
      // awaiting driver cancellation: a pending ask() must observe
      // JOB_CANCELLED, never a stale running/pending state.
      const job = this.store.getJob(jobId);
      if (job !== null && !isTerminal(job.status)) {
        this.store.updateJob(jobId, { status: "cancelled", completedAt: nowIso() });
        this.store.insertAuditLog({
          userId: job.userId,
          intentName: "Shutdown",
          agentId: job.agentId,
          workspaceId: job.workspaceId,
          jobId,
          action: "shutdown",
          securityMode: job.securityMode,
          outcome: "cancelled",
          detail: null,
        });
      }

      entry.finalize();
      if (entry.handle !== null) {
        await entry.handle.cancel().catch(() => undefined);
      }
    }
    this.activeRuns.clear();
  }

  countActiveJobs(): number {
    return this.store.countActiveJobs();
  }

  /**
   * Loads the stored agent session and applies the optional lazy TTL. An
   * expired (or unparsable) timestamp is treated as stale, deleted, and the
   * next ask creates a new agent session. No background timers are involved.
   */
  private resolveExternalSessionId(
    userId: string,
    agentId: string,
    workspaceId: string
  ): string | null {
    const session = this.store.getSessionRecord(userId, agentId, workspaceId);
    if (session === null) {
      return null;
    }

    const ttlMs = this.config.sessions.ttlMs;
    if (ttlMs > 0) {
      const updatedAt = Date.parse(session.updatedAt);
      if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > ttlMs) {
        this.store.clearUserSession(userId, agentId, workspaceId);
        return null;
      }
      // Using a session counts as activity: refresh the TTL timestamp.
      this.store.upsertSession(
        userId,
        agentId,
        workspaceId,
        session.externalSessionId
      );
    }

    return session.externalSessionId;
  }

  private resolveJob(userId: string, jobId?: string): JobRecord | null {
    if (jobId !== undefined) {
      return this.getOwnedJob(userId, jobId);
    }
    const context = this.store.getUserContext(userId);
    if (context?.lastJobId === null || context?.lastJobId === undefined) {
      return null;
    }
    return this.getOwnedJob(userId, context.lastJobId);
  }

  private getOwnedJob(userId: string, jobId: string): JobRecord | null {
    const job = this.store.getJob(jobId);
    return job !== null && job.userId === userId ? job : null;
  }
}
