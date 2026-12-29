import { randomBytes } from 'node:crypto'
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify'
import {
  AskSdkAlexaVerifier,
  type SignatureVerifierLike,
  type TimestampVerifierLike,
} from '@any-agent-alexa/alexa-skill'
import { PACKAGE_VERSION } from './version.js'

export interface PairingCandidate {
  userId: string
  applicationId: string
  requestId?: string
  deviceId?: string
}

export interface CreatePairingServerOptions {
  applicationId: string
  host?: string
  port: number
  onCandidate: (candidate: PairingCandidate) => void | Promise<void>
  onRejected?: (reason: string) => void
  signatureVerifier?: SignatureVerifierLike
  timestampVerifier?: TimestampVerifierLike
  logger?: FastifyServerOptions['logger']
  version?: string
}

export interface PairingServer {
  app: FastifyInstance
  start(): Promise<void>
  close(): Promise<void>
}

function extractDeviceId(body: Record<string, unknown>): string | undefined {
  const context = body['context']
  if (context === null || typeof context !== 'object') {
    return undefined
  }
  const system = (context as Record<string, unknown>)['System']
  if (system === null || typeof system !== 'object') {
    return undefined
  }
  const device = (system as Record<string, unknown>)['device']
  if (device === null || typeof device !== 'object') {
    return undefined
  }
  const deviceId = (device as Record<string, unknown>)['deviceId']
  return typeof deviceId === 'string' && deviceId.trim() !== ''
    ? deviceId.trim()
    : undefined
}

/**
 * Pairing-only public listener. It exposes exactly `GET /healthz` and
 * `POST /alexa`; it never constructs drivers, jobs, SQLite or a skill.
 *
 * The verifier is configured with a random one-time sentinel allowlist entry.
 * A candidate is emitted only after signature/timestamp and applicationId
 * checks pass and the only remaining rejection is the unknown user allowlist.
 * Every skill request still receives HTTP 403 while pairing is active.
 */
export function createPairingServer(
  options: CreatePairingServerOptions,
): PairingServer {
  const candidateAllowlist = [randomBytes(24).toString('hex')]
  const verifier = new AskSdkAlexaVerifier({
    applicationId: options.applicationId,
    allowedUserIds: candidateAllowlist,
    devBypassSignature: false,
    ...(options.signatureVerifier !== undefined
      ? { signatureVerifier: options.signatureVerifier }
      : {}),
    ...(options.timestampVerifier !== undefined
      ? { timestampVerifier: options.timestampVerifier }
      : {}),
  })

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1_048_576,
  })
  const notifyRejected = (reason: string): void => {
    try {
      options.onRejected?.(reason)
    } catch (error) {
      app.log.error({ err: error }, 'Pairing rejection callback failed')
    }
  }
  app.decorateRequest('rawBody', null)
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser(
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

  app.get('/healthz', async () => ({
    ok: true,
    version: options.version ?? PACKAGE_VERSION,
    uptimeSec: Math.round(process.uptime()),
    pairing: true,
  }))

  app.post<{ Body: Record<string, unknown> }>(
    '/alexa',
    async (request, reply) => {
      const rawBody = request.rawBody
      if (!Buffer.isBuffer(rawBody)) {
        notifyRejected('Missing or non-JSON request body')
        return reply.code(403).send({ error: 'pairing_required' })
      }

      const verification = await verifier.verify({
        rawBody,
        headers: request.headers,
        envelope: request.body,
      })

      if (
        !verification.ok &&
        verification.statusCode === 403 &&
        verification.reason === 'userId is not allowed' &&
        typeof verification.userId === 'string' &&
        verification.userId !== '' &&
        typeof verification.applicationId === 'string' &&
        verification.applicationId === options.applicationId
      ) {
        const deviceId = extractDeviceId(request.body)
        const candidate: PairingCandidate = {
          userId: verification.userId,
          applicationId: verification.applicationId,
          ...(typeof request.id === 'string' ? { requestId: request.id } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
        }
        try {
          await options.onCandidate(candidate)
        } catch (error) {
          request.log.error({ err: error }, 'Pairing candidate callback failed')
        }
      } else if (!verification.ok) {
        if (verification.reason === 'userId is not allowed') {
          notifyRejected(
            typeof verification.userId === 'string' &&
              verification.userId !== ''
              ? 'applicationId mismatch'
              : 'Missing Alexa userId in request',
          )
        } else {
          notifyRejected(verification.reason ?? 'Request verification failed')
        }
      }

      // Fail closed: never execute a skill during pairing, and never leak
      // whether the request was otherwise valid.
      return reply.code(403).send({ error: 'pairing_required' })
    },
  )

  app.setErrorHandler(async (error, request, reply) => {
    if (request.url.startsWith('/alexa')) {
      const statusCode = (error as { statusCode?: unknown }).statusCode
      const code = (error as { code?: unknown }).code
      const nonJsonContentType =
        statusCode === 415 || code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
      notifyRejected(
        nonJsonContentType
          ? 'Missing or non-JSON request body'
          : 'Invalid JSON request body',
      )
      return reply.code(403).send({ error: 'pairing_required' })
    }
    const rawStatus = (error as { statusCode?: unknown }).statusCode
    const statusCode =
      typeof rawStatus === 'number' && rawStatus >= 400 ? rawStatus : 500
    return reply.code(statusCode).send({ error: 'pairing_required' })
  })

  let started = false
  return {
    app,
    async start(): Promise<void> {
      if (started) {
        return
      }
      await app.listen({
        host: options.host ?? '127.0.0.1',
        port: options.port,
      })
      started = true
    },
    async close(): Promise<void> {
      await app.close().catch(() => undefined)
      started = false
    },
  }
}
