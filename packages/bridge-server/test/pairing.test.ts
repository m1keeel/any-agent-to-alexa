import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createPairingServer, type PairingCandidate } from '../src/index.js'

const APP_ID = 'amzn1.ask.skill.test'

function fixture(): Record<string, unknown> {
  const url = new URL(
    '../../../tests/fixtures/alexa/es-ES.json',
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >
  return all['askAgent']!
}

function headers(): Record<string, string> {
  return {
    'content-type': 'application/json',
    signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
    signature: 'mock-signature',
  }
}

function makeServer(
  onCandidate: (candidate: PairingCandidate) => void,
  options: {
    applicationId?: string
    signatureVerify?: () => Promise<void>
  } = {},
) {
  const signatureVerify = options.signatureVerify ?? (async () => undefined)
  return createPairingServer({
    applicationId: options.applicationId ?? APP_ID,
    port: 0,
    onCandidate,
    signatureVerifier: { verify: vi.fn(signatureVerify) },
    timestampVerifier: { verify: vi.fn(async () => undefined) },
  })
}

describe('pairing-only server', () => {
  it('exposes healthz and rejects every skill request with 403 pairing_required', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate))
    const health = await server.app.inject({ method: 'GET', url: '/healthz' })
    expect(health.statusCode).toBe(200)
    expect(health.json()).toMatchObject({ ok: true, pairing: true })

    const envelope = fixture()
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: envelope,
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      applicationId: APP_ID,
      userId: 'amzn1.ask.account.test',
      deviceId: 'amzn1.ask.device.test',
    })

    const missing = await server.app.inject({
      method: 'GET',
      url: '/api/status',
    })
    expect(missing.statusCode).toBe(404)
  })

  it('never produces a candidate for an invalid signature', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      signatureVerify: async () => {
        throw new Error('bad signature')
      },
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: fixture(),
    })
    expect(response.statusCode).toBe(403)
    expect(candidates).toHaveLength(0)
  })

  it('never produces a candidate for the wrong applicationId', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate))
    const envelope = fixture()
    ;(
      envelope['context'] as {
        System: { application: { applicationId: string } }
      }
    ).System.application.applicationId = 'amzn1.ask.skill.other'
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: envelope,
    })
    expect(response.statusCode).toBe(403)
    expect(candidates).toHaveLength(0)
  })

  it('emits exactly one candidate per verified unknown-user request', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate))
    const envelope = fixture()
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.intruder'
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: envelope,
    })
    expect(response.statusCode).toBe(403)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.userId).toBe('amzn1.ask.account.intruder')
  })

  it('omits deviceId when the request has no Echo device context', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate))
    const envelope = fixture()
    const context = envelope['context'] as { System: { device?: unknown } }
    delete context.System.device
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: envelope,
    })
    expect(response.statusCode).toBe(403)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).not.toHaveProperty('deviceId')
  })
})
