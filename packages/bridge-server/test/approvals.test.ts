import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  hashPin,
  parseConfig,
  type AgentDriver,
  type BridgeConfig,
  type DriverRegistryPort,
  type JobRecord,
  type NormalizedEvent,
  type PendingApprovalRecord,
  type RunHandle,
} from '@any-agent-alexa/core'
import { createBridgeSkill } from '@any-agent-alexa/alexa-skill'
import { createBridgeServers, type BridgeServers } from '../src/index.js'

interface Harness {
  servers: BridgeServers
  store: SqliteStore
  manager: JobManager
  config: BridgeConfig
}

const harnesses: Harness[] = []

function makeConfig(options: { token?: string } = {}): BridgeConfig {
  return parseConfig(
    {
      version: 1,
      server: { host: '127.0.0.1', port: 3456 },
      localApi: {
        enabled: true,
        host: '127.0.0.1',
        port: 3457,
        ...(options.token !== undefined ? { token: options.token } : {}),
      },
      alexa: {
        applicationId: 'amzn1.ask.skill.test',
        allowedUserIds: ['amzn1.ask.account.test'],
        syncBudgetMs: 1000,
        defaultLocale: 'en-US',
      },
      storage: { dbPath: ':memory:' },
      defaults: {
        agentId: 'claude',
        securityMode: 'confirm-write',
        jobTimeoutMs: 5000,
      },
      security: { ...hashPin('1234'), approvalTtlMs: 60_000 },
      agents: {
        claude: {
          driver: 'generic-cli',
          displayName: 'Claude Code',
          aliases: ['claude'],
          enabled: true,
          securityMode: 'confirm-write',
          driverConfig: { command: 'echo', argsTemplate: ['{{prompt}}'] },
        },
      },
      workspaces: {},
    },
    {},
  )
}

function makeDriver(): AgentDriver {
  return {
    kind: 'generic-cli',
    capabilities: {
      streaming: true,
      resumeSession: false,
      cancel: true,
      readOnlyFlag: false,
      approvalGate: false,
    },
    async healthcheck() {
      return { ok: true }
    },
    async startRun(
      _input,
      _config,
      emit: (event: NormalizedEvent) => void,
    ): Promise<RunHandle> {
      setTimeout(() => emit({ type: 'completed', rawText: 'All good.' }), 10)
      return { cancel: async () => undefined }
    },
  }
}

function makeHarness(options: { token?: string } = {}): Harness {
  const config = makeConfig(options)
  const store = new SqliteStore(':memory:')
  const driver = makeDriver()
  const registry: DriverRegistryPort = { getDriver: () => driver }
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({ config, store, resolver, registry })
  const skill = createBridgeSkill(manager, {
    defaultLocale: config.alexa.defaultLocale,
  })
  const servers = createBridgeServers({
    config,
    store,
    jobManager: manager,
    registry,
    skill,
    alexaVerifier: { verify: async () => ({ ok: true }) },
  })
  const harness: Harness = { servers, store, manager, config }
  harnesses.push(harness)
  return harness
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.shutdown()
    await harness.servers.close()
    harness.store.close()
  }
})

async function pendingApprovalId(harness: Harness): Promise<string> {
  const ask = await harness.manager.ask({
    userId: 'amzn1.ask.account.test',
    locale: 'en-US',
    query: 'write the config',
  })
  expect(ask.outcome).toBe('needs_approval')
  return ask.approvalId ?? ''
}

describe('GET /api/approvals', () => {
  it('lists approvals and validates status/limit query parameters', async () => {
    const harness = makeHarness()
    const approvalId = await pendingApprovalId(harness)

    const response = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/approvals?status=pending&limit=10',
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      approvals: Array<{
        id: string
        kind: string
        status: string
        jobId: string
      }>
    }
    expect(body.approvals).toHaveLength(1)
    expect(body.approvals[0]).toMatchObject({
      id: approvalId,
      kind: 'preflight',
      status: 'pending',
    })

    const badStatus = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/approvals?status=bogus',
    })
    expect(badStatus.statusCode).toBe(400)
    expect((badStatus.json() as { error: string }).error).toBe('invalid_status')

    const badLimit = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/approvals?limit=zero',
    })
    expect(badLimit.statusCode).toBe(400)
    expect((badLimit.json() as { error: string }).error).toBe('invalid_limit')

    for (const limit of ['10abc', '0', '-1', '1.5']) {
      const badNumericLimit = await harness.servers.localApp.inject({
        method: 'GET',
        url: `/api/approvals?limit=${limit}`,
      })
      expect(badNumericLimit.statusCode, limit).toBe(400)
      expect((badNumericLimit.json() as { error: string }).error, limit).toBe(
        'invalid_limit',
      )
    }
  })

  it('is never exposed on the public listener', async () => {
    const harness = makeHarness()
    const response = await harness.servers.publicApp.inject({
      method: 'GET',
      url: '/api/approvals',
    })
    expect(response.statusCode).toBe(404)
  })
})

describe('POST /api/approvals/:id/resolve', () => {
  it('approves an approval and starts the job', async () => {
    const harness = makeHarness()
    const approvalId = await pendingApprovalId(harness)

    const response = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/resolve`,
      payload: { approved: true },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      resolved: boolean
      approval: { status: string }
      job: { status: string }
    }
    expect(body.resolved).toBe(true)
    expect(body.approval.status).toBe('approved')
    expect(body.job.status).toBe('completed')

    const second = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/resolve`,
      payload: { approved: true },
    })
    expect(second.statusCode).toBe(200)
    const secondBody = second.json() as {
      resolved: boolean
      approval: { status: string }
      job: { status: string }
    }
    expect(secondBody.resolved).toBe(false)
    expect(secondBody.approval.status).toBe('approved')
    expect(secondBody.job.status).toBe('completed')
  })

  it('rejects an approval and cancels the job', async () => {
    const harness = makeHarness()
    const approvalId = await pendingApprovalId(harness)

    const response = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/resolve`,
      payload: { approved: false },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      resolved: boolean
      approval: { status: string }
      job: { status: string; errorCode: string }
    }
    expect(body.resolved).toBe(true)
    expect(body.approval.status).toBe('rejected')
    expect(body.job.status).toBe('cancelled')
    expect(body.job.errorCode).toBe('APPROVAL_REJECTED')
  })

  it('refuses to approve an expired approval and cancels the job', async () => {
    const harness = makeHarness()
    const now = new Date().toISOString()
    const job: JobRecord = {
      id: 'expired-job',
      userId: 'amzn1.ask.account.test',
      agentId: 'claude',
      workspaceId: null,
      externalSessionId: null,
      deviceId: null,
      locale: null,
      prompt: 'write the config',
      securityMode: 'confirm-write',
      status: 'needs_approval',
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
    }
    const approval: PendingApprovalRecord = {
      id: 'expired-approval',
      jobId: job.id,
      userId: job.userId,
      agentId: job.agentId,
      workspaceId: null,
      kind: 'preflight',
      driverApprovalId: null,
      summary: 'old request',
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      resolvedAt: null,
    }
    harness.store.insertJob(job)
    harness.store.insertPendingApproval(approval)

    const response = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approval.id}/resolve`,
      payload: { approved: true },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      resolved: boolean
      approval: { status: string }
      job: { status: string; errorCode: string }
    }
    expect(body.resolved).toBe(false)
    expect(body.approval.status).toBe('expired')
    expect(body.job.status).toBe('cancelled')
    expect(body.job.errorCode).toBe('APPROVAL_EXPIRED')

    const pending = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/approvals?status=pending',
    })
    expect((pending.json() as { approvals: unknown[] }).approvals).toHaveLength(
      0,
    )
  })

  it('returns 400 for an invalid body and 404 for an unknown approval', async () => {
    const harness = makeHarness()
    const invalid = await harness.servers.localApp.inject({
      method: 'POST',
      url: '/api/approvals/whatever/resolve',
      payload: { approved: 'yes' },
    })
    expect(invalid.statusCode).toBe(400)
    expect((invalid.json() as { error: string }).error).toBe('invalid_body')

    const missingBody = await harness.servers.localApp.inject({
      method: 'POST',
      url: '/api/approvals/whatever/resolve',
      payload: {},
    })
    expect(missingBody.statusCode).toBe(400)

    const unknown = await harness.servers.localApp.inject({
      method: 'POST',
      url: '/api/approvals/missing/resolve',
      payload: { approved: true },
    })
    expect(unknown.statusCode).toBe(404)
    expect(
      (unknown.json() as { error: string; approvalId: string }).approvalId,
    ).toBe('missing')
  })

  it('enforces the loopback bearer token', async () => {
    const harness = makeHarness({ token: '0123456789abcdef' })
    const approvalId = await pendingApprovalId(harness)

    const unauthorized = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/resolve`,
      payload: { approved: true },
    })
    expect(unauthorized.statusCode).toBe(401)

    const listedWithoutAuth = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/approvals',
    })
    expect(listedWithoutAuth.statusCode).toBe(401)

    const authorized = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/approvals/${approvalId}/resolve`,
      headers: { authorization: 'Bearer 0123456789abcdef' },
      payload: { approved: true },
    })
    expect(authorized.statusCode).toBe(200)
  })
})
