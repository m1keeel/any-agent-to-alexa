import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import type {
  ApprovalStatus,
  AuditLogInput,
  JobRecord,
  JobStatus,
  PendingApprovalRecord,
  ProgressTargetKind,
  SecurityMode,
  SessionRecord,
  UserContextRecord,
} from '../contracts/index.js'

interface SqliteModule {
  DatabaseSync: new (path: string) => DatabaseSyncType
}

let cachedSqliteModule: SqliteModule | undefined

function loadSqliteModule(): SqliteModule {
  if (cachedSqliteModule === undefined) {
    const require = createRequire(import.meta.url)
    cachedSqliteModule = require('node:sqlite') as SqliteModule
  }
  return cachedSqliteModule
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  workspace_id TEXT,
  external_session_id TEXT,
  prompt TEXT NOT NULL,
  security_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_summary TEXT,
  last_tool_name TEXT,
  raw_result TEXT,
  spoken_result TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_user_status ON jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_user_agent_status ON jobs(user_id, agent_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, agent_id, workspace_id)
);

CREATE TABLE IF NOT EXISTS user_context (
  user_id TEXT PRIMARY KEY,
  active_agent_id TEXT,
  active_workspace_id TEXT,
  last_job_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  user_id TEXT NOT NULL,
  intent_name TEXT NOT NULL,
  agent_id TEXT,
  workspace_id TEXT,
  job_id TEXT,
  action TEXT NOT NULL,
  security_mode TEXT,
  outcome TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);
`

const SCHEMA_V2 = `
ALTER TABLE jobs ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE pending_approvals ADD COLUMN agent_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pending_approvals ADD COLUMN workspace_id TEXT;
ALTER TABLE pending_approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'preflight';
ALTER TABLE pending_approvals ADD COLUMN driver_approval_id TEXT;

CREATE INDEX IF NOT EXISTS idx_pending_approvals_user_status
  ON pending_approvals(user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS pin_attempts (
  user_id TEXT PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
`

const SCHEMA_V3 = `
ALTER TABLE jobs ADD COLUMN device_id TEXT;
ALTER TABLE jobs ADD COLUMN locale TEXT;
ALTER TABLE user_context ADD COLUMN last_device_id TEXT;
`

const SCHEMA_V4 = `
ALTER TABLE jobs ADD COLUMN last_progress_target TEXT;
ALTER TABLE jobs ADD COLUMN last_progress_target_kind TEXT;
`

export interface ListJobsOptions {
  limit?: number
  status?: JobStatus
}

export interface UserContextPatch {
  activeAgentId?: string | null
  activeWorkspaceId?: string | null
  lastJobId?: string | null
  lastDeviceId?: string | null
}

export interface LastObservedDevice {
  userId: string
  deviceId: string
  updatedAt: string
}

export interface StoreOptions {
  /** Override clock for deterministic tests. */
  now?: () => string
  /**
   * Marks interrupted queued/running jobs as failed on startup. Defaults to
   * true for the daemon; diagnostics disable it to stay read-only.
   */
  recoverInterrupted?: boolean
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function rowToJob(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row['id']),
    userId: String(row['user_id']),
    agentId: String(row['agent_id']),
    workspaceId: text(row['workspace_id']),
    externalSessionId: text(row['external_session_id']),
    deviceId: text(row['device_id']),
    locale: text(row['locale']),
    prompt: String(row['prompt']),
    securityMode: String(row['security_mode']) as SecurityMode,
    status: String(row['status']) as JobStatus,
    progressSummary: text(row['progress_summary']),
    lastToolName: text(row['last_tool_name']),
    lastProgressTarget: text(row['last_progress_target']) ?? null,
    lastProgressTargetKind:
      (text(row['last_progress_target_kind']) as ProgressTargetKind | null) ??
      null,
    toolCallCount: Number(row['tool_call_count'] ?? 0),
    rawResult: text(row['raw_result']),
    spokenResult: text(row['spoken_result']),
    errorCode: text(row['error_code']),
    errorMessage: text(row['error_message']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    completedAt: text(row['completed_at']),
  }
}

function rowToApproval(row: Record<string, unknown>): PendingApprovalRecord {
  const kind = String(row['kind'] ?? 'preflight')
  return {
    id: String(row['id']),
    jobId: String(row['job_id']),
    userId: String(row['user_id']),
    agentId: String(row['agent_id'] ?? ''),
    workspaceId: text(row['workspace_id']),
    kind: kind === 'midrun' ? 'midrun' : 'preflight',
    driverApprovalId: text(row['driver_approval_id']),
    summary: String(row['summary']),
    status: String(row['status'] ?? 'pending') as ApprovalStatus,
    expiresAt: String(row['expires_at']),
    createdAt: String(row['created_at']),
    resolvedAt: text(row['resolved_at']),
  }
}

/**
 * SQLite persistence for jobs, sessions, user context, approvals and audit logs.
 *
 * Uses the built-in `node:sqlite` `DatabaseSync` driver (zero native addons) in
 * WAL mode with a busy timeout. All access is synchronous on the daemon thread,
 * which also makes the "one active job per user+agent" check race-free.
 */
export class SqliteStore {
  private readonly db: DatabaseSyncType
  private readonly now: () => string
  private closed = false

  constructor(dbPath: string, options: StoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString())

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    const { DatabaseSync } = loadSqliteModule()
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.migrate()
    if (options.recoverInterrupted !== false) {
      this.recoverInterruptedJobs()
    }
  }

  private migrate(): void {
    this.db.exec('BEGIN')
    try {
      this.db.exec(SCHEMA_V1)
      const existing = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = 1')
        .get()
      if (existing === undefined) {
        this.db
          .prepare(
            'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          )
          .run(1, this.now())
      }

      const v2 = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = 2')
        .get()
      if (v2 === undefined) {
        this.db.exec(SCHEMA_V2)
        this.db
          .prepare(
            'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          )
          .run(2, this.now())
      }

      const v3 = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = 3')
        .get()
      if (v3 === undefined) {
        this.db.exec(SCHEMA_V3)
        this.db
          .prepare(
            'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          )
          .run(3, this.now())
      }

      const v4 = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = 4')
        .get()
      if (v4 === undefined) {
        this.db.exec(SCHEMA_V4)
        this.db
          .prepare(
            'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          )
          .run(4, this.now())
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Startup crash recovery: any job left queued/running/needs_approval by a
   * previous daemon process is marked as failed (`DAEMON_RESTARTED`) and any
   * dangling pending approval is cancelled.
   */
  recoverInterruptedJobs(): number {
    const now = this.now()
    this.db
      .prepare(
        `UPDATE pending_approvals
            SET status = 'cancelled',
                resolved_at = ?
          WHERE status = 'pending'`,
      )
      .run(now)
    const result = this.db
      .prepare(
        `UPDATE jobs
            SET status = 'failed',
                error_code = 'DAEMON_RESTARTED',
                error_message = 'Job interrupted by bridge daemon restart',
                updated_at = ?,
                completed_at = ?
          WHERE status IN ('queued', 'running', 'needs_approval')`,
      )
      .run(now, now)
    return Number(result.changes)
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get()
    return row?.['ok'] === 1
  }

  insertJob(job: JobRecord): void {
    this.db
      .prepare(
        `INSERT INTO jobs (
           id, user_id, agent_id, workspace_id, external_session_id, device_id, locale,
           prompt, security_mode, status, progress_summary, last_tool_name,
           last_progress_target, last_progress_target_kind, tool_call_count,
           raw_result, spoken_result, error_code, error_message, created_at, updated_at,
           completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.userId,
        job.agentId,
        job.workspaceId,
        job.externalSessionId,
        job.deviceId ?? null,
        job.locale ?? null,
        job.prompt,
        job.securityMode,
        job.status,
        job.progressSummary,
        job.lastToolName,
        job.lastProgressTarget ?? null,
        job.lastProgressTargetKind ?? null,
        job.toolCallCount,
        job.rawResult,
        job.spokenResult,
        job.errorCode,
        job.errorMessage,
        job.createdAt,
        job.updatedAt,
        job.completedAt,
      )
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId)
    return row === undefined ? null : rowToJob(row)
  }

  findActiveJob(userId: string, agentId: string): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
          WHERE user_id = ? AND agent_id = ? AND status IN ('queued', 'running', 'needs_approval')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(userId, agentId)
    return row === undefined ? null : rowToJob(row)
  }

  findLatestActiveJob(userId: string): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
          WHERE user_id = ? AND status IN ('queued', 'running', 'needs_approval')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(userId)
    return row === undefined ? null : rowToJob(row)
  }

  listJobs(options: ListJobsOptions = {}): JobRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100))
    const rows =
      options.status !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?',
            )
            .all(options.status, limit)
        : this.db
            .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
            .all(limit)
    return rows.map((row) => rowToJob(row))
  }

  countActiveJobs(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running', 'needs_approval')",
      )
      .get()
    return Number(row?.['count'] ?? 0)
  }

  updateJob(
    jobId: string,
    patch: Partial<
      Pick<
        JobRecord,
        | 'status'
        | 'externalSessionId'
        | 'progressSummary'
        | 'lastToolName'
        | 'lastProgressTarget'
        | 'lastProgressTargetKind'
        | 'toolCallCount'
        | 'rawResult'
        | 'spokenResult'
        | 'errorCode'
        | 'errorMessage'
        | 'completedAt'
      >
    >,
  ): void {
    const columns: Record<keyof typeof patch, string> = {
      status: 'status',
      externalSessionId: 'external_session_id',
      progressSummary: 'progress_summary',
      lastToolName: 'last_tool_name',
      lastProgressTarget: 'last_progress_target',
      lastProgressTargetKind: 'last_progress_target_kind',
      toolCallCount: 'tool_call_count',
      rawResult: 'raw_result',
      spokenResult: 'spoken_result',
      errorCode: 'error_code',
      errorMessage: 'error_message',
      completedAt: 'completed_at',
    }
    const assignments: string[] = []
    const values: (string | number | null)[] = []
    for (const [key, column] of Object.entries(columns) as [
      keyof typeof columns,
      string,
    ][]) {
      const value = patch[key]
      if (value !== undefined) {
        assignments.push(`${column} = ?`)
        values.push(value)
      }
    }
    assignments.push('updated_at = ?')
    values.push(this.now())
    this.db
      .prepare(`UPDATE jobs SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...values, jobId)
  }

  updateJobProgress(jobId: string, summary: string, toolName?: string): void {
    this.db
      .prepare(
        `UPDATE jobs
            SET progress_summary = ?, last_tool_name = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(summary, toolName ?? null, this.now(), jobId)
  }

  incrementJobToolProgress(
    jobId: string,
    summary: string,
    toolName?: string,
    target?: string,
    targetKind?: ProgressTargetKind,
  ): number {
    this.db
      .prepare(
        `UPDATE jobs
            SET tool_call_count = tool_call_count + 1,
                progress_summary = ?,
                last_tool_name = ?,
                last_progress_target = ?,
                last_progress_target_kind = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        summary,
        toolName ?? null,
        target ?? null,
        targetKind ?? null,
        this.now(),
        jobId,
      )
    const row = this.db
      .prepare('SELECT tool_call_count FROM jobs WHERE id = ?')
      .get(jobId)
    return Number(row?.['tool_call_count'] ?? 0)
  }

  updateJobToolProgress(
    jobId: string,
    summary: string,
    toolName?: string,
    target?: string,
    targetKind?: ProgressTargetKind,
  ): number {
    this.db
      .prepare(
        `UPDATE jobs
            SET progress_summary = ?,
                last_tool_name = ?,
                last_progress_target = ?,
                last_progress_target_kind = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        summary,
        toolName ?? null,
        target ?? null,
        targetKind ?? null,
        this.now(),
        jobId,
      )
    const row = this.db
      .prepare('SELECT tool_call_count FROM jobs WHERE id = ?')
      .get(jobId)
    return Number(row?.['tool_call_count'] ?? 0)
  }

  updateJobSessionId(jobId: string, externalSessionId: string): void {
    this.db
      .prepare(
        'UPDATE jobs SET external_session_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(externalSessionId, this.now(), jobId)
  }

  getSession(
    userId: string,
    agentId: string,
    workspaceId: string,
  ): string | null {
    return (
      this.getSessionRecord(userId, agentId, workspaceId)?.externalSessionId ??
      null
    )
  }

  /**
   * Returns the stored agent session together with its last activity time so
   * callers can apply a lazy TTL without a background timer.
   */
  getSessionRecord(
    userId: string,
    agentId: string,
    workspaceId: string,
  ): SessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT user_id, agent_id, workspace_id, external_session_id, updated_at
           FROM sessions
          WHERE user_id = ? AND agent_id = ? AND workspace_id = ?`,
      )
      .get(userId, agentId, workspaceId)
    return row === undefined
      ? null
      : {
          userId: String(row['user_id']),
          agentId: String(row['agent_id']),
          workspaceId: String(row['workspace_id']),
          externalSessionId: String(row['external_session_id']),
          updatedAt: String(row['updated_at']),
        }
  }

  upsertSession(
    userId: string,
    agentId: string,
    workspaceId: string,
    externalSessionId: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO sessions (user_id, agent_id, workspace_id, external_session_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, agent_id, workspace_id)
         DO UPDATE SET external_session_id = excluded.external_session_id,
                       updated_at = excluded.updated_at`,
      )
      .run(userId, agentId, workspaceId, externalSessionId, this.now())
  }

  listSessionsForUser(userId: string): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT user_id, agent_id, workspace_id, external_session_id, updated_at
           FROM sessions
          WHERE user_id = ?`,
      )
      .all(userId)
    return rows.map((row) => ({
      userId: String(row['user_id']),
      agentId: String(row['agent_id']),
      workspaceId: String(row['workspace_id']),
      externalSessionId: String(row['external_session_id']),
      updatedAt: String(row['updated_at']),
    }))
  }

  clearSessionsForUser(userId: string): number {
    const result = this.db
      .prepare('DELETE FROM sessions WHERE user_id = ?')
      .run(userId)
    return Number(result.changes)
  }

  clearUserSession(
    userId: string,
    agentId: string,
    workspaceId: string,
  ): boolean {
    const result = this.db
      .prepare(
        'DELETE FROM sessions WHERE user_id = ? AND agent_id = ? AND workspace_id = ?',
      )
      .run(userId, agentId, workspaceId)
    return Number(result.changes) > 0
  }

  getUserContext(userId: string): UserContextRecord | null {
    const row = this.db
      .prepare('SELECT * FROM user_context WHERE user_id = ?')
      .get(userId)
    if (row === undefined) {
      return null
    }
    return {
      userId: String(row['user_id']),
      activeAgentId: text(row['active_agent_id']),
      activeWorkspaceId: text(row['active_workspace_id']),
      lastJobId: text(row['last_job_id']),
      lastDeviceId: text(row['last_device_id']),
      updatedAt: String(row['updated_at']),
    }
  }

  /**
   * Returns the most recently updated user context with an observed ASK
   * device id. Used by the loopback device endpoint and `aata echo bind`.
   */
  getLastObservedDevice(): LastObservedDevice | null {
    const row = this.db
      .prepare(
        `SELECT user_id, last_device_id, updated_at
           FROM user_context
          WHERE last_device_id IS NOT NULL AND last_device_id <> ''
          ORDER BY updated_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get()
    if (row === undefined) {
      return null
    }
    return {
      userId: String(row['user_id']),
      deviceId: String(row['last_device_id']),
      updatedAt: String(row['updated_at']),
    }
  }

  /**
   * Upserts a user context row. Omitted fields keep their previous value;
   * `null` explicitly clears them.
   */
  upsertUserContext(userId: string, patch: UserContextPatch): void {
    const current = this.getUserContext(userId)
    const activeAgentId =
      patch.activeAgentId !== undefined
        ? patch.activeAgentId
        : (current?.activeAgentId ?? null)
    const activeWorkspaceId =
      patch.activeWorkspaceId !== undefined
        ? patch.activeWorkspaceId
        : (current?.activeWorkspaceId ?? null)
    const lastJobId =
      patch.lastJobId !== undefined
        ? patch.lastJobId
        : (current?.lastJobId ?? null)
    const lastDeviceId =
      patch.lastDeviceId !== undefined
        ? patch.lastDeviceId
        : (current?.lastDeviceId ?? null)
    this.db
      .prepare(
        `INSERT INTO user_context (user_id, active_agent_id, active_workspace_id, last_job_id, last_device_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id)
         DO UPDATE SET active_agent_id = excluded.active_agent_id,
                       active_workspace_id = excluded.active_workspace_id,
                       last_job_id = excluded.last_job_id,
                       last_device_id = excluded.last_device_id,
                       updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        activeAgentId,
        activeWorkspaceId,
        lastJobId,
        lastDeviceId,
        this.now(),
      )
  }

  /**
   * Clears the pointer to the last job without deleting the job row or its
   * stored result. Returns `true` when a non-null pointer was cleared.
   */
  clearLastJob(userId: string): boolean {
    const context = this.getUserContext(userId)
    if (context === null || context.lastJobId === null) {
      return false
    }
    this.db
      .prepare(
        'UPDATE user_context SET last_job_id = NULL, updated_at = ? WHERE user_id = ?',
      )
      .run(this.now(), userId)
    return true
  }

  insertPendingApproval(approval: PendingApprovalRecord): void {
    this.db
      .prepare(
        `INSERT INTO pending_approvals (
           id, job_id, user_id, agent_id, workspace_id, kind, driver_approval_id,
           summary, status, expires_at, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.jobId,
        approval.userId,
        approval.agentId,
        approval.workspaceId,
        approval.kind,
        approval.driverApprovalId,
        approval.summary,
        approval.status,
        approval.expiresAt,
        approval.createdAt,
        approval.resolvedAt,
      )
  }

  getPendingApproval(approvalId: string): PendingApprovalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM pending_approvals WHERE id = ?')
      .get(approvalId)
    return row === undefined ? null : rowToApproval(row)
  }

  findLatestPendingApprovalForUser(
    userId: string,
  ): PendingApprovalRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM pending_approvals
          WHERE user_id = ? AND status = 'pending'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(userId)
    return row === undefined ? null : rowToApproval(row)
  }

  findLatestPendingApprovalForJob(jobId: string): PendingApprovalRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM pending_approvals
          WHERE job_id = ? AND status = 'pending'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(jobId)
    return row === undefined ? null : rowToApproval(row)
  }

  listPendingApprovals(
    options: { status?: ApprovalStatus; limit?: number } = {},
  ): PendingApprovalRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100))
    const rows =
      options.status !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM pending_approvals
                WHERE status = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?`,
            )
            .all(options.status, limit)
        : this.db
            .prepare(
              `SELECT * FROM pending_approvals
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?`,
            )
            .all(limit)
    return rows.map((row) => rowToApproval(row))
  }

  updatePendingApprovalStatus(
    id: string,
    status: ApprovalStatus,
    resolvedAt?: string,
  ): void {
    this.db
      .prepare(
        'UPDATE pending_approvals SET status = ?, resolved_at = ? WHERE id = ?',
      )
      .run(status, resolvedAt ?? this.now(), id)
  }

  cancelPendingApprovalsForJob(jobId: string): number {
    const result = this.db
      .prepare(
        `UPDATE pending_approvals
            SET status = 'cancelled', resolved_at = ?
          WHERE job_id = ? AND status = 'pending'`,
      )
      .run(this.now(), jobId)
    return Number(result.changes)
  }

  getPinAttemptState(userId: string): {
    failedAttempts: number
    lockedUntil: string | null
  } {
    const row = this.db
      .prepare(
        'SELECT failed_attempts, locked_until FROM pin_attempts WHERE user_id = ?',
      )
      .get(userId)
    if (row === undefined) {
      return { failedAttempts: 0, lockedUntil: null }
    }

    const lockedUntil = text(row['locked_until'])
    if (lockedUntil !== null) {
      const until = Date.parse(lockedUntil)
      // An expired lockout starts a fresh attempt window without a timer.
      if (!Number.isFinite(until) || until <= Date.parse(this.now())) {
        this.resetPinAttempts(userId)
        return { failedAttempts: 0, lockedUntil: null }
      }
    }
    return {
      failedAttempts: Number(row['failed_attempts'] ?? 0),
      lockedUntil,
    }
  }

  recordPinFailure(
    userId: string,
    maxAttempts: number,
    lockoutDurationMs: number,
  ): {
    failedAttempts: number
    lockedOut: boolean
    lockedUntil: string | null
    remainingAttempts: number
  } {
    const current = this.getPinAttemptState(userId)
    if (current.lockedUntil !== null) {
      return {
        failedAttempts: current.failedAttempts,
        lockedOut: true,
        lockedUntil: current.lockedUntil,
        remainingAttempts: 0,
      }
    }

    const failedAttempts = current.failedAttempts + 1
    const lockedOut = failedAttempts >= maxAttempts
    const lockedUntil = lockedOut
      ? new Date(Date.parse(this.now()) + lockoutDurationMs).toISOString()
      : null
    this.db
      .prepare(
        `INSERT INTO pin_attempts (user_id, failed_attempts, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id)
         DO UPDATE SET failed_attempts = excluded.failed_attempts,
                       locked_until = excluded.locked_until,
                       updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        lockedOut ? maxAttempts : failedAttempts,
        lockedUntil,
        this.now(),
      )

    return {
      failedAttempts: lockedOut ? maxAttempts : failedAttempts,
      lockedOut,
      lockedUntil,
      remainingAttempts: lockedOut
        ? 0
        : Math.max(0, maxAttempts - failedAttempts),
    }
  }

  resetPinAttempts(userId: string): void {
    this.db.prepare('DELETE FROM pin_attempts WHERE user_id = ?').run(userId)
  }

  insertAuditLog(entry: AuditLogInput): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (
           timestamp, user_id, intent_name, agent_id, workspace_id, job_id,
           action, security_mode, outcome, detail
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.now(),
        entry.userId,
        entry.intentName,
        entry.agentId ?? null,
        entry.workspaceId ?? null,
        entry.jobId ?? null,
        entry.action,
        entry.securityMode ?? null,
        entry.outcome,
        entry.detail ?? null,
      )
  }

  listAuditLogs(limit = 20): Array<Record<string, unknown>> {
    return this.db
      .prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 100)))
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.db.close()
  }
}
