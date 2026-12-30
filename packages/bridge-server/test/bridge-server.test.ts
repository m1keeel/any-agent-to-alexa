import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  parseConfig,
  type AgentDriver,
  type BridgeConfig,
  type DriverRegistryPort,
  type NormalizedEvent,
  type RunHandle,
} from '@any-agent-alexa/core'
import {
  createBridgeSkill,
  type AlexaVerifyInput,
} from '@any-agent-alexa/alexa-skill'
import { createBridgeServers, type BridgeServers } from '../src/index.js'
import { PACKAGE_VERSION } from '../src/version.js'

interface Harness {
  servers: BridgeServers
  store: SqliteStore
  manager: JobManager
  config: BridgeConfig
  driver: AgentDriver
  behavior: { mode: 'complete' | 'hang' }
  verifierResult: {
    ok: boolean
    statusCode?: 401 | 403
    reason?: string
    userId?: string
  }
  verifyInputs: AlexaVerifyInput[]
}

const harnesses: Harness[] = []

function makeConfig(
  options: {
    token?: string
    outboundAlexa?: boolean
    notifications?: boolean
  } = {},
): BridgeConfig {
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
        securityMode: 'read-only',
        jobTimeoutMs: 15000,
      },
      ...(options.outboundAlexa === true
        ? { outbound: { alexa: { enabled: true, mode: 'announce' } } }
        : {}),
      ...(options.notifications === true
        ? { notifications: { enabled: true } }
        : {}),
      agents: {
        claude: {
          driver: 'generic-cli',
          displayName: 'Claude Code',
          aliases: ['claude'],
          enabled: true,
          driverConfig: { command: 'echo', argsTemplate: ['{{prompt}}'] },
        },
      },
      workspaces: {},
    },
    {},
  )
}

function makeDriver(behavior: { mode: 'complete' | 'hang' }): AgentDriver {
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
      return { ok: true, detail: 'fake driver ready' }
    },
    async startRun(
      _input,
      _config,
      emit: (event: NormalizedEvent) => void,
    ): Promise<RunHandle> {
      if (behavior.mode === 'complete') {
        const timer = setTimeout(() => {
          emit({ type: 'completed', rawText: 'All good.' })
        }, 10)
        timer.unref?.()
      }
      return {
        cancel: async () => undefined,
      }
    },
  }
}

function makeHarness(
  options: {
    token?: string
    outboundAlexa?: boolean
    notifications?: boolean
  } = {},
): Harness {
  const config = makeConfig(options)
  const store = new SqliteStore(':memory:')
  const behaviorState: { mode: 'complete' | 'hang' } = { mode: 'complete' }
  const driver = makeDriver(behaviorState)
  const registry: DriverRegistryPort = { getDriver: () => driver }
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({ config, store, resolver, registry })
  const skill = createBridgeSkill(manager, {
    defaultLocale: config.alexa.defaultLocale,
  })
  const verifierResult: Harness['verifierResult'] = {
    ok: true,
    userId: 'amzn1.ask.account.test',
  }
  const verifyInputs: AlexaVerifyInput[] = []
  const alexaVerifier = {
    async verify(input: AlexaVerifyInput) {
      verifyInputs.push(input)
      return verifierResult
    },
  }

  const servers = createBridgeServers({
    config,
    store,
    jobManager: manager,
    registry,
    skill,
    alexaVerifier,
  })

  const harness: Harness = {
    servers,
    store,
    manager,
    config,
    driver,
    behavior: behaviorState,
    verifierResult,
    verifyInputs,
  }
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

function alexaFixture(): Record<string, unknown> {
  const url = new URL(
    '../../../tests/fixtures/alexa/en-US.json',
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >
  return all['askAgent']!
}

function speechOf(response: Record<string, unknown>): string {
  const body = response['response'] as Record<string, unknown> | undefined
  const outputSpeech = body?.['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

describe('public listener', () => {
  it('serves GET /healthz', async () => {
    const harness = makeHarness()
    const response = await harness.servers.publicApp.inject({
      method: 'GET',
      url: '/healthz',
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      ok: boolean
      version: string
      uptimeSec: number
    }
    expect(body.ok).toBe(true)
    expect(body.version).toBe(PACKAGE_VERSION)
    expect(typeof body.uptimeSec).toBe('number')
  })

  it('preserves the raw body and completes a full Alexa round-trip', async () => {
    const harness = makeHarness()
    const envelope = alexaFixture()
    const raw = JSON.stringify(envelope, null, 2)

    const response = await harness.servers.publicApp.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: raw,
    })

    expect(response.statusCode).toBe(200)
    const body = response.json() as Record<string, unknown>
    expect(speechOf(body)).toBe('All good.')
    expect(harness.store.listJobs()).toHaveLength(1)
    expect(harness.verifyInputs).toHaveLength(1)
    expect(harness.verifyInputs[0]?.rawBody.toString('utf8')).toBe(raw)
    expect(harness.verifyInputs[0]?.envelope).toMatchObject({ version: '1.0' })
  })

  it('rejects 401/403 and does not invoke the skill', async () => {
    const harness = makeHarness()
    harness.verifierResult.ok = false
    harness.verifierResult.statusCode = 401
    harness.verifierResult.reason = 'invalid signature'
    const unauthorized = await harness.servers.publicApp.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: alexaFixture(),
    })
    expect(unauthorized.statusCode).toBe(401)
    expect(harness.store.listJobs()).toHaveLength(0)

    harness.verifierResult.statusCode = 403
    harness.verifierResult.reason = 'applicationId mismatch'
    const forbidden = await harness.servers.publicApp.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: alexaFixture(),
    })
    expect(forbidden.statusCode).toBe(403)
    expect(harness.store.listJobs()).toHaveLength(0)
  })

  it('returns 403 with a setup pair hint for disallowed users without logging userId', async () => {
    const config = makeConfig()
    const store = new SqliteStore(':memory:')
    const driver = makeDriver({ mode: 'complete' })
    const registry: DriverRegistryPort = { getDriver: () => driver }
    const resolver = new AgentWorkspaceResolver(config, store)
    const manager = new JobManager({ config, store, resolver, registry })
    const skill = createBridgeSkill(manager, {
      defaultLocale: config.alexa.defaultLocale,
    })
    const secretUserId = 'amzn1.ask.account.per-skill-secret'
    const logs: string[] = []
    const servers = createBridgeServers({
      config,
      store,
      jobManager: manager,
      registry,
      skill,
      alexaVerifier: {
        async verify() {
          return {
            ok: false,
            statusCode: 403 as const,
            reason: 'userId is not allowed',
            userId: secretUserId,
          }
        },
      },
      logger: {
        level: 'warn',
        stream: {
          write(line: string) {
            logs.push(line)
          },
        },
      },
    })
    try {
      const response = await servers.publicApp.inject({
        method: 'POST',
        url: '/alexa',
        headers: { 'content-type': 'application/json' },
        payload: alexaFixture(),
      })
      expect(response.statusCode).toBe(403)
      expect(response.json()).toEqual({ error: 'userId is not allowed' })
      const logged = logs.join('')
      expect(logged).not.toContain(secretUserId)
      const entries = logged
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const warning = entries.find(
        (entry) => entry['msg'] === 'Alexa request verification failed',
      )
      expect(warning).toMatchObject({
        reason: 'userId is not allowed',
        hint: 'Alexa userIds are per-skill. Run "aata setup pair" to capture the userId for the active skill and add it to alexa.allowedUserIds.',
      })
    } finally {
      await manager.shutdown()
      await servers.close()
      store.close()
    }
  })

  it('does not expose /api routes on the public listener', async () => {
    const harness = makeHarness()
    const response = await harness.servers.publicApp.inject({
      method: 'GET',
      url: '/api/status',
    })
    expect(response.statusCode).toBe(404)
  })

  it('returns 400 for invalid JSON bodies', async () => {
    const harness = makeHarness()
    const response = await harness.servers.publicApp.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    })
    expect(response.statusCode).toBe(400)
  })

  it('returns 500 when the skill invocation throws', async () => {
    const harness = makeHarness()
    const failingSkill = {
      async invoke(): Promise<Record<string, unknown>> {
        throw new Error('skill boom')
      },
    }
    const servers = createBridgeServers({
      config: harness.config,
      store: harness.store,
      jobManager: harness.manager,
      registry: { getDriver: () => harness.driver },
      skill: failingSkill,
      alexaVerifier: {
        async verify() {
          return { ok: true }
        },
      },
    })
    const response = await servers.publicApp.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: alexaFixture(),
    })
    expect(response.statusCode).toBe(500)
    await servers.close()
  })
})

describe('local admin listener', () => {
  it('serves status, jobs and job details', async () => {
    const harness = makeHarness()
    const ask = await harness.manager.ask({
      userId: 'amzn1.ask.account.test',
      locale: 'en-US',
      query: 'status please',
    })
    expect(ask.outcome).toBe('completed')

    const status = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/status',
    })
    expect(status.statusCode).toBe(200)
    const statusBody = status.json() as {
      ok: boolean
      agents: Array<{ id: string }>
      workspaces: unknown[]
      activeJobsCount: number
      securityDefault: string
    }
    expect(statusBody.ok).toBe(true)
    expect(statusBody.agents.map((agent) => agent.id)).toContain('claude')
    expect(statusBody.securityDefault).toBe('read-only')

    const jobs = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/jobs?limit=10',
    })
    expect(jobs.statusCode).toBe(200)
    const jobsBody = jobs.json() as { jobs: Array<{ id: string }> }
    expect(jobsBody.jobs).toHaveLength(1)

    const detail = await harness.servers.localApp.inject({
      method: 'GET',
      url: `/api/jobs/${ask.jobId}`,
    })
    expect(detail.statusCode).toBe(200)
    expect((detail.json() as { job: { id: string } }).job.id).toBe(ask.jobId)

    const missing = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/jobs/nope',
    })
    expect(missing.statusCode).toBe(404)
  })

  it('validates job list query parameters', async () => {
    const harness = makeHarness()
    const badStatus = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/jobs?status=bogus',
    })
    expect(badStatus.statusCode).toBe(400)
    for (const limit of ['zero', '5abc', '0', '-1', '1.5']) {
      const badLimit = await harness.servers.localApp.inject({
        method: 'GET',
        url: `/api/jobs?limit=${limit}`,
      })
      expect(badLimit.statusCode, limit).toBe(400)
      expect((badLimit.json() as { error: string }).error, limit).toBe(
        'invalid_limit',
      )
    }
  })

  it('reports outbound feature flags without secrets', async () => {
    const disabled = makeHarness()
    const disabledHealth = await disabled.servers.localApp.inject({
      method: 'GET',
      url: '/api/health',
    })
    expect(disabledHealth.statusCode).toBe(200)
    expect(disabledHealth.json()).toMatchObject({
      ok: true,
      outboundAlexaEnabled: false,
      notificationsEnabled: false,
    })
    expect(JSON.stringify(disabledHealth.json())).not.toContain('token')
    expect(JSON.stringify(disabledHealth.json())).not.toContain('secret')

    const enabled = makeHarness({ outboundAlexa: true, notifications: true })
    const enabledStatus = await enabled.servers.localApp.inject({
      method: 'GET',
      url: '/api/status',
    })
    expect(enabledStatus.json()).toMatchObject({
      outboundAlexaEnabled: true,
      notificationsEnabled: true,
    })
  })

  it('returns the last observed ASK device on the loopback API', async () => {
    const harness = makeHarness()
    const empty = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/devices/last',
    })
    expect(empty.statusCode).toBe(200)
    expect(empty.json()).toEqual({ found: false })

    harness.store.upsertUserContext('amzn1.ask.account.test', {
      lastDeviceId: 'amzn1.ask.device.office',
    })
    const found = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/devices/last',
    })
    expect(found.json()).toMatchObject({
      found: true,
      deviceId: 'amzn1.ask.device.office',
      userId: 'amzn1.ask.account.test',
    })
  })

  it('cancels active jobs and returns 404 for unknown ids', async () => {
    const harness = makeHarness()
    harness.behavior.mode = 'hang'
    const askPromise = harness.manager.ask({
      userId: 'amzn1.ask.account.test',
      locale: 'en-US',
      query: 'hang on',
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const job = harness.store.listJobs()[0]
    expect(job).toBeDefined()

    const cancel = await harness.servers.localApp.inject({
      method: 'POST',
      url: `/api/jobs/${job?.id}/cancel`,
    })
    expect(cancel.statusCode).toBe(200)
    expect((cancel.json() as { cancelled: boolean }).cancelled).toBe(true)
    await askPromise

    const unknown = await harness.servers.localApp.inject({
      method: 'POST',
      url: '/api/jobs/nope/cancel',
    })
    expect(unknown.statusCode).toBe(404)
  })

  it('exposes driver health', async () => {
    const harness = makeHarness()
    const response = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/drivers/health',
    })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      drivers: Record<string, { ok: boolean; detail?: string }>
    }
    expect(body.drivers['claude']).toEqual({
      ok: true,
      detail: 'fake driver ready',
    })
  })

  it('enforces an optional bearer token in constant time', async () => {
    const harness = makeHarness({ token: '0123456789abcdef' })
    const missing = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/status',
    })
    expect(missing.statusCode).toBe(401)

    const wrong = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/status',
      headers: { authorization: 'Bearer wrong-token-wrong' },
    })
    expect(wrong.statusCode).toBe(401)

    const ok = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/status',
      headers: { authorization: 'Bearer 0123456789abcdef' },
    })
    expect(ok.statusCode).toBe(200)

    const deviceMissing = await harness.servers.localApp.inject({
      method: 'GET',
      url: '/api/devices/last',
    })
    expect(deviceMissing.statusCode).toBe(401)
  })

  it('starts and closes both listeners on ephemeral ports', async () => {
    const harness = makeHarness()
    const config: BridgeConfig = {
      ...harness.config,
      server: { host: '127.0.0.1', port: 0 },
      localApi: { ...harness.config.localApi, port: 0 },
    }
    const servers = createBridgeServers({
      config,
      store: harness.store,
      jobManager: harness.manager,
      registry: { getDriver: () => harness.driver },
      skill: { invoke: async () => ({ version: '1.0', response: {} }) },
      alexaVerifier: { verify: async () => ({ ok: true }) },
    })

    try {
      await servers.start()
      expect(servers.publicApp.server.listening).toBe(true)
      expect(servers.localApp.server.listening).toBe(true)
      expect(servers.publicApp.server.address()).not.toBeNull()
      expect(servers.localApp.server.address()).not.toBeNull()
    } finally {
      await servers.close()
    }
    expect(servers.publicApp.server.listening).toBe(false)
    expect(servers.localApp.server.listening).toBe(false)
  })

  it('refuses to start the admin listener on a non-loopback host', async () => {
    const harness = makeHarness()
    const config: BridgeConfig = {
      ...harness.config,
      server: { host: '127.0.0.1', port: 0 },
      localApi: { ...harness.config.localApi, host: '0.0.0.0', port: 0 },
    }
    const servers = createBridgeServers({
      config,
      store: harness.store,
      jobManager: harness.manager,
      registry: { getDriver: () => harness.driver },
      skill: { invoke: async () => ({ version: '1.0', response: {} }) },
      alexaVerifier: { verify: async () => ({ ok: true }) },
    })
    try {
      await expect(servers.start()).rejects.toThrow(/not loopback/)
      expect(servers.publicApp.server.listening).toBe(false)
    } finally {
      await servers.close()
    }
  })
})
