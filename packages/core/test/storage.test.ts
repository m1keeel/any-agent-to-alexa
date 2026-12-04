import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteStore, type JobRecord } from '../src/index.js'

const dirs: string[] = []

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-store-'))
  dirs.push(dir)
  return join(dir, 'bridge.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = new Date().toISOString()
  return {
    id: overrides.id ?? 'job-1',
    userId: 'user-1',
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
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

describe('SqliteStore', () => {
  it('runs migrations, ping and stores jobs', () => {
    const store = new SqliteStore(':memory:')
    expect(store.ping()).toBe(true)
    store.insertJob(makeJob({ id: 'job-a' }))
    const job = store.getJob('job-a')
    expect(job?.prompt).toBe('hello')
    expect(job?.status).toBe('queued')
    expect(store.findActiveJob('user-1', 'claude')?.id).toBe('job-a')
    expect(store.countActiveJobs()).toBe(1)
    store.close()
  })

  it('finds active jobs only for the same user and agent', () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(makeJob({ id: 'job-a', status: 'running' }))
    expect(store.findActiveJob('user-1', 'claude')?.id).toBe('job-a')
    expect(store.findActiveJob('user-2', 'claude')).toBeNull()
    expect(store.findActiveJob('user-1', 'opencode')).toBeNull()
    store.close()
  })

  it('lists jobs with status and limit filters', () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(
      makeJob({
        id: 'a',
        status: 'completed',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    store.insertJob(
      makeJob({
        id: 'b',
        status: 'failed',
        createdAt: '2026-01-02T00:00:00.000Z',
      }),
    )
    store.insertJob(
      makeJob({
        id: 'c',
        status: 'completed',
        createdAt: '2026-01-03T00:00:00.000Z',
      }),
    )
    expect(store.listJobs().map((job) => job.id)).toEqual(['c', 'b', 'a'])
    expect(
      store.listJobs({ status: 'completed' }).map((job) => job.id),
    ).toEqual(['c', 'a'])
    expect(store.listJobs({ limit: 1 }).map((job) => job.id)).toEqual(['c'])
    store.close()
  })

  it('recovers interrupted jobs on startup and leaves completed jobs intact', () => {
    const dbPath = tempDb()
    const first = new SqliteStore(dbPath)
    first.insertJob(makeJob({ id: 'queued', status: 'queued' }))
    first.insertJob(makeJob({ id: 'running', status: 'running' }))
    first.insertJob(makeJob({ id: 'done', status: 'completed' }))
    first.close()

    const second = new SqliteStore(dbPath)
    const queued = second.getJob('queued')
    const running = second.getJob('running')
    expect(queued?.status).toBe('failed')
    expect(queued?.errorCode).toBe('DAEMON_RESTARTED')
    expect(running?.status).toBe('failed')
    expect(running?.errorMessage).toContain('restart')
    expect(second.getJob('done')?.status).toBe('completed')
    second.close()
  })

  it('keeps session uniqueness per user+agent+workspace', () => {
    const store = new SqliteStore(':memory:')
    store.upsertSession('u1', 'claude', '', 'session-1')
    store.upsertSession('u1', 'claude', '', 'session-2')
    store.upsertSession('u1', 'claude', 'repo', 'session-3')
    expect(store.getSession('u1', 'claude', '')).toBe('session-2')
    expect(store.getSession('u1', 'claude', 'repo')).toBe('session-3')
    expect(store.getSession('u2', 'claude', '')).toBeNull()
    store.close()
  })

  it("clears only one user's sessions and leaves other users and jobs intact", () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(
      makeJob({ id: 'job-u1', userId: 'u1', status: 'completed' }),
    )
    store.insertJob(
      makeJob({ id: 'job-u2', userId: 'u2', status: 'completed' }),
    )
    store.upsertSession('u1', 'claude', '', 'session-u1')
    store.upsertSession('u1', 'opencode', 'repo', 'session-u1b')
    store.upsertSession('u2', 'claude', '', 'session-u2')
    store.upsertUserContext('u1', { lastJobId: 'job-u1' })

    expect(store.clearSessionsForUser('u1')).toBe(2)
    expect(store.getSession('u1', 'claude', '')).toBeNull()
    expect(store.getSession('u1', 'opencode', 'repo')).toBeNull()
    expect(store.getSession('u2', 'claude', '')).toBe('session-u2')
    expect(store.getUserContext('u1')?.lastJobId).toBe('job-u1')
    expect(store.getJob('job-u1')?.status).toBe('completed')
    expect(store.getJob('job-u2')?.status).toBe('completed')
    store.close()
  })

  it('clears a single session row without touching the others', () => {
    const store = new SqliteStore(':memory:')
    store.upsertSession('u1', 'claude', '', 'session-1')
    store.upsertSession('u1', 'claude', 'repo', 'session-2')
    store.upsertSession('u2', 'claude', '', 'session-3')

    expect(store.clearUserSession('u1', 'claude', '')).toBe(true)
    expect(store.clearUserSession('u1', 'claude', '')).toBe(false)
    expect(store.getSession('u1', 'claude', '')).toBeNull()
    expect(store.getSession('u1', 'claude', 'repo')).toBe('session-2')
    expect(store.getSession('u2', 'claude', '')).toBe('session-3')
    store.close()
  })

  it('clears lastJobId without deleting jobs or stored results', () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(
      makeJob({ id: 'job-a', status: 'completed', spokenResult: 'kept' }),
    )
    store.upsertUserContext('u1', {
      activeAgentId: 'claude',
      lastJobId: 'job-a',
    })

    expect(store.clearLastJob('u1')).toBe(true)
    expect(store.clearLastJob('u1')).toBe(false)
    const context = store.getUserContext('u1')
    expect(context?.lastJobId).toBeNull()
    expect(context?.activeAgentId).toBe('claude')
    expect(store.getJob('job-a')?.spokenResult).toBe('kept')
    expect(store.listJobs()).toHaveLength(1)
    store.close()
  })

  it('returns session timestamps for lazy TTL checks', () => {
    const store = new SqliteStore(':memory:', {
      now: () => '2026-01-01T00:00:00.000Z',
    })
    store.upsertSession('u1', 'claude', '', 'session-1')
    expect(store.getSessionRecord('u1', 'claude', '')).toMatchObject({
      userId: 'u1',
      agentId: 'claude',
      workspaceId: '',
      externalSessionId: 'session-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(store.getSessionRecord('u2', 'claude', '')).toBeNull()
    store.close()
  })

  it('merges user context patches without clobbering other fields', () => {
    const store = new SqliteStore(':memory:')
    store.upsertUserContext('u1', {
      activeAgentId: 'claude',
      activeWorkspaceId: 'repo',
    })
    store.upsertUserContext('u1', { lastJobId: 'job-9' })
    let context = store.getUserContext('u1')
    expect(context?.activeAgentId).toBe('claude')
    expect(context?.activeWorkspaceId).toBe('repo')
    expect(context?.lastJobId).toBe('job-9')

    store.upsertUserContext('u1', { activeWorkspaceId: null })
    context = store.getUserContext('u1')
    expect(context?.activeWorkspaceId).toBeNull()
    expect(context?.activeAgentId).toBe('claude')
    store.close()
  })

  it('updates job fields and progress', () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(makeJob({ id: 'job-a' }))
    store.updateJob('job-a', { status: 'running' })
    store.updateJobProgress('job-a', 'Running tests', 'Bash')
    store.updateJob('job-a', {
      status: 'completed',
      rawResult: 'all green',
      spokenResult: 'Todo verde.',
      completedAt: new Date().toISOString(),
    })
    const job = store.getJob('job-a')
    expect(job?.status).toBe('completed')
    expect(job?.progressSummary).toBe('Running tests')
    expect(job?.lastToolName).toBe('Bash')
    expect(job?.spokenResult).toBe('Todo verde.')
    expect(store.countActiveJobs()).toBe(0)
    store.close()
  })

  it('writes audit logs', () => {
    const store = new SqliteStore(':memory:')
    store.insertAuditLog({
      userId: 'u1',
      intentName: 'AskAgentIntent',
      action: 'ask',
      outcome: 'denied',
      securityMode: 'confirm-write',
      detail: 'blocked',
    })
    const logs = store.listAuditLogs()
    expect(logs).toHaveLength(1)
    expect(logs[0]?.['outcome']).toBe('denied')
    store.close()
  })

  it('persists pending approvals for Phase 2', () => {
    const store = new SqliteStore(':memory:')
    store.insertJob(makeJob({ id: 'job-a' }))
    const now = new Date().toISOString()
    store.insertPendingApproval({
      id: 'approval-1',
      jobId: 'job-a',
      userId: 'u1',
      agentId: 'claude',
      workspaceId: null,
      kind: 'preflight',
      driverApprovalId: null,
      summary: 'write file',
      status: 'pending',
      expiresAt: now,
      createdAt: now,
      resolvedAt: null,
    })
    expect(store.getPendingApproval('approval-1')?.summary).toBe('write file')
    store.close()
  })
})
