import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SqliteStore,
  type JobRecord,
  type PendingApprovalRecord,
} from '../src/index.js'

const dirs: string[] = []

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-store-v2-'))
  dirs.push(dir)
  return join(dir, 'bridge.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-01-01T00:00:00.000Z'
  return {
    id: 'job-1',
    userId: 'user-1',
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
    deviceId: null,
    locale: null,
    prompt: 'hello',
    securityMode: 'read-only',
    status: 'queued',
    progressSummary: null,
    lastToolName: null,
    toolCallCount: 0,
    rawResult: null,
    spokenResult: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  }
}

function makeApproval(
  overrides: Partial<PendingApprovalRecord> = {},
): PendingApprovalRecord {
  return {
    id: 'approval-1',
    jobId: 'job-1',
    userId: 'user-1',
    agentId: 'claude',
    workspaceId: null,
    kind: 'preflight',
    driverApprovalId: null,
    summary: 'write files',
    status: 'pending',
    expiresAt: '2026-01-01T00:03:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
    ...overrides,
  }
}

describe('SqliteStore schema v2', () => {
  it('migrates an existing v1 database and defaults tool_call_count to 0', () => {
    const dbPath = tempDb()
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE jobs (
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
      CREATE TABLE pending_approvals (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2025-01-01T00:00:00.000Z');
    `)
    legacy
      .prepare(
        `INSERT INTO jobs (id, user_id, agent_id, status, prompt, security_mode, created_at, updated_at)
         VALUES ('legacy-job', 'user-1', 'claude', 'completed', 'old', 'read-only', '2025-01-01', '2025-01-01')`,
      )
      .run()
    legacy.close()

    const store = new SqliteStore(dbPath, { recoverInterrupted: false })
    try {
      expect(store.getJob('legacy-job')?.toolCallCount).toBe(0)
      expect(
        store.incrementJobToolProgress('legacy-job', 'Running tests', 'bash'),
      ).toBe(1)
      store.insertJob(makeJob({ id: 'new-job' }))
      store.insertPendingApproval(
        makeApproval({
          id: 'midrun-1',
          jobId: 'new-job',
          kind: 'midrun',
          driverApprovalId: 'driver-7',
        }),
      )
      expect(store.getPendingApproval('midrun-1')).toMatchObject({
        kind: 'midrun',
        driverApprovalId: 'driver-7',
        agentId: 'claude',
      })
    } finally {
      store.close()
    }

    const verify = new DatabaseSync(dbPath)
    try {
      const row = verify
        .prepare('SELECT version FROM schema_migrations WHERE version = 2')
        .get()
      expect(row).toBeDefined()
      const columns = verify.prepare('PRAGMA table_info(pin_attempts)').all()
      expect(columns.length).toBeGreaterThan(0)
    } finally {
      verify.close()
    }
  })

  it('cancels pending approvals when recovering interrupted jobs', () => {
    const dbPath = tempDb()
    const first = new SqliteStore(dbPath)
    first.insertJob(makeJob({ id: 'running-job', status: 'running' }))
    first.insertPendingApproval(
      makeApproval({ id: 'pending-1', jobId: 'running-job' }),
    )
    first.close()

    const second = new SqliteStore(dbPath)
    try {
      expect(second.getJob('running-job')?.status).toBe('failed')
      expect(second.getPendingApproval('pending-1')?.status).toBe('cancelled')
      expect(second.getPendingApproval('pending-1')?.resolvedAt).not.toBeNull()
    } finally {
      second.close()
    }
  })
})

describe('SqliteStore tool progress', () => {
  it('increments the tool counter and updates the latest tool fields', () => {
    const store = new SqliteStore(':memory:')
    try {
      store.insertJob(makeJob({ id: 'job-a' }))
      expect(
        store.incrementJobToolProgress('job-a', 'Running tests', 'bash'),
      ).toBe(1)
      expect(
        store.incrementJobToolProgress('job-a', 'Editing app.ts', 'edit'),
      ).toBe(2)
      const job = store.getJob('job-a')
      expect(job?.toolCallCount).toBe(2)
      expect(job?.progressSummary).toBe('Editing app.ts')
      expect(job?.lastToolName).toBe('edit')
    } finally {
      store.close()
    }
  })

  it('updates target metadata without incrementing the tool counter', () => {
    const store = new SqliteStore(':memory:')
    try {
      store.insertJob(makeJob({ id: 'job-a' }))
      expect(store.incrementJobToolProgress('job-a', 'write', 'write')).toBe(1)
      expect(
        store.updateJobToolProgress(
          'job-a',
          'write: notas.txt',
          'write',
          'notas.txt',
          'file',
        ),
      ).toBe(1)
      const job = store.getJob('job-a')
      expect(job?.toolCallCount).toBe(1)
      expect(job?.progressSummary).toBe('write: notas.txt')
      expect(job?.lastToolName).toBe('write')
      expect(job?.lastProgressTarget).toBe('notas.txt')
      expect(job?.lastProgressTargetKind).toBe('file')
      expect(
        store.incrementJobToolProgress(
          'job-a',
          'read: app.ts',
          'read',
          'app.ts',
          'file',
        ),
      ).toBe(2)
    } finally {
      store.close()
    }
  })
})

describe('SqliteStore pending approvals', () => {
  it('finds the newest pending approval per user and job', () => {
    const store = new SqliteStore(':memory:')
    try {
      store.insertJob(makeJob({ id: 'job-a' }))
      store.insertJob(makeJob({ id: 'job-b' }))
      store.insertPendingApproval(
        makeApproval({
          id: 'old',
          jobId: 'job-a',
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      )
      store.insertPendingApproval(
        makeApproval({
          id: 'new',
          jobId: 'job-b',
          kind: 'midrun',
          driverApprovalId: 'driver-1',
          createdAt: '2026-01-01T00:05:00.000Z',
        }),
      )
      store.insertPendingApproval(
        makeApproval({
          id: 'rejected',
          jobId: 'job-a',
          status: 'rejected',
          createdAt: '2026-01-01T00:10:00.000Z',
        }),
      )

      expect(store.findLatestPendingApprovalForUser('user-1')?.id).toBe('new')
      expect(store.findLatestPendingApprovalForJob('job-a')?.id).toBe('old')
      expect(
        store.listPendingApprovals({ status: 'pending' }).map((a) => a.id),
      ).toEqual(['new', 'old'])
      expect(
        store.listPendingApprovals({ status: 'rejected' }).map((a) => a.id),
      ).toEqual(['rejected'])
      expect(store.listPendingApprovals({ limit: 1 }).map((a) => a.id)).toEqual(
        ['rejected'],
      )
    } finally {
      store.close()
    }
  })

  it('updates approval status and cancels all pending approvals for a job', () => {
    const store = new SqliteStore(':memory:')
    try {
      store.insertJob(makeJob({ id: 'job-a' }))
      store.insertJob(makeJob({ id: 'job-b' }))
      store.insertPendingApproval(makeApproval({ id: 'a1', jobId: 'job-a' }))
      store.insertPendingApproval(makeApproval({ id: 'a2', jobId: 'job-a' }))
      store.insertPendingApproval(makeApproval({ id: 'b1', jobId: 'job-b' }))

      store.updatePendingApprovalStatus('a1', 'approved')
      expect(store.getPendingApproval('a1')?.status).toBe('approved')
      expect(store.getPendingApproval('a1')?.resolvedAt).not.toBeNull()

      expect(store.cancelPendingApprovalsForJob('job-a')).toBe(1)
      expect(store.getPendingApproval('a2')?.status).toBe('cancelled')
      expect(store.getPendingApproval('b1')?.status).toBe('pending')
    } finally {
      store.close()
    }
  })
})

describe('SqliteStore PIN attempts', () => {
  it('counts consecutive failures, locks out and reports remaining attempts', () => {
    const store = new SqliteStore(':memory:', {
      now: () => '2026-01-01T00:00:00.000Z',
    })
    try {
      expect(store.getPinAttemptState('u1')).toEqual({
        failedAttempts: 0,
        lockedUntil: null,
      })

      const first = store.recordPinFailure('u1', 3, 300_000)
      expect(first).toMatchObject({
        failedAttempts: 1,
        lockedOut: false,
        remainingAttempts: 2,
      })
      const second = store.recordPinFailure('u1', 3, 300_000)
      expect(second).toMatchObject({
        failedAttempts: 2,
        lockedOut: false,
        remainingAttempts: 1,
      })
      const third = store.recordPinFailure('u1', 3, 300_000)
      expect(third.lockedOut).toBe(true)
      expect(third.remainingAttempts).toBe(0)
      expect(third.lockedUntil).toBe('2026-01-01T00:05:00.000Z')

      expect(store.getPinAttemptState('u1').lockedUntil).toBe(
        '2026-01-01T00:05:00.000Z',
      )

      // A locked-out user stays locked without incrementing the counter.
      expect(store.recordPinFailure('u1', 3, 300_000).lockedOut).toBe(true)
    } finally {
      store.close()
    }
  })

  it('expires the lockout window and resets the counter on success', () => {
    let now = '2026-01-01T00:00:00.000Z'
    const store = new SqliteStore(':memory:', { now: () => now })
    try {
      store.recordPinFailure('u1', 3, 300_000)
      store.recordPinFailure('u1', 3, 300_000)
      store.recordPinFailure('u1', 3, 300_000)
      expect(store.getPinAttemptState('u1').failedAttempts).toBe(3)

      now = '2026-01-01T00:05:01.000Z'
      expect(store.getPinAttemptState('u1')).toEqual({
        failedAttempts: 0,
        lockedUntil: null,
      })

      store.recordPinFailure('u1', 3, 300_000)
      store.resetPinAttempts('u1')
      expect(store.getPinAttemptState('u1')).toEqual({
        failedAttempts: 0,
        lockedUntil: null,
      })
    } finally {
      store.close()
    }
  })
})
