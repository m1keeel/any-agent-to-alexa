import { timingSafeEqual } from 'node:crypto'
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify'
import type { BridgeConfig } from '@any-agent-alexa/core'
import {
  type ApprovalStatus,
  type DriverRegistryPort,
  type HealthcheckResult,
  type JobRecord,
  type JobStatus,
  type PendingApprovalRecord,
  type ResolveApprovalResult,
  type SqliteStore,
} from '@any-agent-alexa/core'
import type {
  AlexaRequestVerifier,
  AlexaSkill,
} from '@any-agent-alexa/alexa-skill'
import { PACKAGE_VERSION } from './version.js'

export interface CreateBridgeServersOptions {
  config: BridgeConfig
  store: SqliteStore
  jobManager: {
    countActiveJobs(): number
    cancelJobById(
      jobId: string,
    ): Promise<{ found: boolean; cancelled: boolean }>
    resolveApprovalById(
      approvalId: string,
      approved: boolean,
    ): Promise<ResolveApprovalResult>
    shutdown?(): Promise<void>
  }
  registry: DriverRegistryPort
  skill: AlexaSkill
  alexaVerifier: AlexaRequestVerifier
  logger?: FastifyServerOptions['logger']
  version?: string
}

export interface BridgeServers {
  publicApp: FastifyInstance
  localApp: FastifyInstance
  start(): Promise<void>
  close(): Promise<void>
}

const JOB_STATUSES: readonly JobStatus[] = [
  'queued',
  'running',
  'needs_approval',
  'completed',
  'failed',
  'cancelled',
]

const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
]

function parsePositiveIntQuery(
  raw: string | undefined,
  defaultValue: number,
): number {
  if (raw === undefined) {
    return defaultValue
  }
  return /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN
}

function safeTokenEquals(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided, 'utf8')
  const expectedBuffer = Buffer.from(expected, 'utf8')
  if (providedBuffer.length !== expectedBuffer.length) {
    return false
  }
  return timingSafeEqual(providedBuffer, expectedBuffer)
}

function checkBearer(
  authorization: string | undefined,
  expectedToken: string,
): boolean {
  if (authorization === undefined) {
    return false
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  if (match === null || match[1] === undefined) {
    return false
  }
  return safeTokenEquals(match[1], expectedToken)
}

function agentSummaries(config: BridgeConfig): Array<Record<string, unknown>> {
  return Object.entries(config.agents).map(([id, agent]) => ({
    id,
    displayName: agent.displayName,
    driver: agent.driver,
    enabled: agent.enabled,
    securityMode: agent.securityMode ?? config.defaults.securityMode,
  }))
}

function workspaceSummaries(
  config: BridgeConfig,
): Array<Record<string, unknown>> {
  return Object.entries(config.workspaces).map(([id, workspace]) => ({
    id,
    displayName: workspace.displayName,
    defaultAgentId: workspace.defaultAgentId ?? null,
  }))
}

/**
 * Builds the two physically separated Fastify listeners:
 * - public webhook listener: only `POST /alexa` + `GET /healthz`
 * - loopback admin listener: `/api/*` (never exposed through the tunnel)
 */
export function createBridgeServers(
  options: CreateBridgeServersOptions,
): BridgeServers {
  const { config, store, jobManager, registry, skill, alexaVerifier } = options
  const version = options.version ?? PACKAGE_VERSION

  const publicApp = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1_048_576,
  })
  publicApp.decorateRequest('rawBody', null)
  publicApp.removeContentTypeParser('application/json')
  publicApp.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: 1_048_576 },
    (request, body, done) => {
      try {
        const buffer =
          typeof body === 'string' ? Buffer.from(body, 'utf8') : body
        request.rawBody = buffer
        const parsed: unknown = JSON.parse(buffer.toString('utf8'))
        done(null, parsed)
      } catch (error) {
        const parseError = error as Error & { statusCode?: number }
        parseError.statusCode = 400
        done(parseError, undefined)
      }
    },
  )

  publicApp.get('/healthz', async () => ({
    ok: true,
    version,
    uptimeSec: Math.round(process.uptime()),
  }))

  publicApp.post<{ Body: Record<string, unknown> }>(
    '/alexa',
    async (request, reply) => {
      const rawBody = request.rawBody
      if (!Buffer.isBuffer(rawBody)) {
        request.log.warn('Alexa request missing raw body buffer')
        return reply.code(401).send({ error: 'Missing request body' })
      }

      const verification = await alexaVerifier.verify({
        rawBody,
        headers: request.headers,
        envelope: request.body,
      })
      if (!verification.ok) {
        request.log.warn(
          {
            reason: verification.reason,
            statusCode: verification.statusCode,
            ...(verification.reason === 'userId is not allowed'
              ? {
                  hint: 'Alexa userIds are per-skill. Run "aata setup pair" to capture the userId for the active skill and add it to alexa.allowedUserIds.',
                }
              : {}),
          },
          'Alexa request verification failed',
        )
        return reply
          .code(verification.statusCode ?? 401)
          .send({ error: verification.reason ?? 'unauthorized' })
      }

      try {
        const response = await skill.invoke(request.body)
        return reply.code(200).send(response)
      } catch (error) {
        request.log.error({ err: error }, 'Alexa skill invocation failed')
        return reply.code(500).send({ error: 'internal_error' })
      }
    },
  )

  // Local admin API: loopback only.
  const localApp = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1_048_576,
  })

  if (config.localApi.token !== undefined) {
    const token = config.localApi.token
    localApp.addHook('onRequest', async (request, reply) => {
      if (!request.url.startsWith('/api/')) {
        return
      }
      if (!checkBearer(request.headers.authorization, token)) {
        return reply.code(401).send({ error: 'unauthorized' })
      }
    })
  }

  localApp.get('/api/health', async () => ({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    outboundAlexaEnabled: config.outbound.alexa.enabled,
    notificationsEnabled: config.notifications.enabled,
  }))

  localApp.get('/api/status', async () => ({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    securityDefault: config.defaults.securityMode,
    agents: agentSummaries(config),
    workspaces: workspaceSummaries(config),
    activeJobsCount: jobManager.countActiveJobs(),
    outboundAlexaEnabled: config.outbound.alexa.enabled,
    notificationsEnabled: config.notifications.enabled,
  }))

  localApp.get('/api/devices/last', async () => {
    const observed = store.getLastObservedDevice()
    return observed === null
      ? { found: false }
      : {
          found: true,
          deviceId: observed.deviceId,
          userId: observed.userId,
          updatedAt: observed.updatedAt,
        }
  })

  localApp.get<{ Querystring: { limit?: string; status?: string } }>(
    '/api/jobs',
    async (request, reply) => {
      const limit = parsePositiveIntQuery(request.query.limit, 20)
      if (!Number.isFinite(limit) || limit < 1) {
        return reply.code(400).send({ error: 'invalid_limit' })
      }
      const status = request.query.status
      if (status !== undefined && !JOB_STATUSES.includes(status as JobStatus)) {
        return reply.code(400).send({ error: 'invalid_status' })
      }
      const jobs: JobRecord[] = store.listJobs({
        limit,
        ...(status !== undefined ? { status: status as JobStatus } : {}),
      })
      return { jobs }
    },
  )

  localApp.get<{ Params: { id: string } }>(
    '/api/jobs/:id',
    async (request, reply) => {
      const job = store.getJob(request.params.id)
      if (job === null) {
        return reply.code(404).send({ error: 'not_found' })
      }
      return { job }
    },
  )

  localApp.post<{ Params: { id: string } }>(
    '/api/jobs/:id/cancel',
    async (request, reply) => {
      const result = await jobManager.cancelJobById(request.params.id)
      if (!result.found) {
        return reply
          .code(404)
          .send({ error: 'not_found', jobId: request.params.id })
      }
      return { cancelled: result.cancelled, jobId: request.params.id }
    },
  )

  localApp.get<{ Querystring: { status?: string; limit?: string } }>(
    '/api/approvals',
    async (request, reply) => {
      const limit = parsePositiveIntQuery(request.query.limit, 20)
      if (!Number.isFinite(limit) || limit < 1) {
        return reply.code(400).send({ error: 'invalid_limit' })
      }
      const status = request.query.status
      if (
        status !== undefined &&
        !APPROVAL_STATUSES.includes(status as ApprovalStatus)
      ) {
        return reply.code(400).send({ error: 'invalid_status' })
      }
      const approvals: PendingApprovalRecord[] = store.listPendingApprovals({
        limit,
        ...(status !== undefined ? { status: status as ApprovalStatus } : {}),
      })
      return { approvals }
    },
  )

  localApp.post<{ Params: { id: string }; Body: { approved?: unknown } }>(
    '/api/approvals/:id/resolve',
    async (request, reply) => {
      const approved = request.body?.approved
      if (typeof approved !== 'boolean') {
        return reply.code(400).send({ error: 'invalid_body' })
      }
      const result = await jobManager.resolveApprovalById(
        request.params.id,
        approved,
      )
      if (!result.found) {
        return reply
          .code(404)
          .send({ error: 'not_found', approvalId: request.params.id })
      }
      return {
        resolved: result.resolved,
        approval: result.approval,
        job: result.job,
      }
    },
  )

  localApp.get('/api/drivers/health', async () => {
    const enabledAgents = Object.entries(config.agents).filter(
      ([, agent]) => agent.enabled,
    )
    const settled = await Promise.allSettled(
      enabledAgents.map(async ([agentId, agent]) => {
        const driver = registry.getDriver(agent.driver, agent.driverConfig)
        if (driver === undefined) {
          return {
            agentId,
            result: {
              ok: false,
              detail: 'DRIVER_NOT_FOUND',
            } satisfies HealthcheckResult,
          }
        }
        return { agentId, result: await driver.healthcheck(agent.driverConfig) }
      }),
    )

    const drivers: Record<string, HealthcheckResult> = {}
    settled.forEach((outcome, index) => {
      const entry = enabledAgents[index]
      if (entry === undefined) {
        return
      }
      const agentId = entry[0]
      if (outcome.status === 'fulfilled') {
        drivers[agentId] = outcome.value.result
      } else {
        drivers[agentId] = {
          ok: false,
          detail: (outcome.reason as Error).message,
        }
      }
    })
    return { drivers }
  })

  let started = false
  const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost'])

  return {
    publicApp,
    localApp,
    async start(): Promise<void> {
      if (started) {
        return
      }
      if (config.localApi.enabled && !loopbackHosts.has(config.localApi.host)) {
        throw new Error(
          `localApi.host "${config.localApi.host}" is not loopback; refusing to expose /api/*`,
        )
      }
      await publicApp.listen({
        host: config.server.host,
        port: config.server.port,
      })
      if (config.localApi.enabled) {
        try {
          await localApp.listen({
            host: config.localApi.host,
            port: config.localApi.port,
          })
        } catch (error) {
          await publicApp.close().catch(() => undefined)
          throw error
        }
      }
      started = true
    },
    async close(): Promise<void> {
      await Promise.allSettled([publicApp.close(), localApp.close()])
      await jobManager.shutdown?.().catch(() => undefined)
      await registry.shutdown?.().catch(() => undefined)
      started = false
    },
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Raw request bytes captured by the Alexa JSON content-type parser. */
    rawBody: Buffer | null
  }
}
