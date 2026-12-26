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
    timestampVerify?: () => Promise<void>
    onRejected?: (reason: string) => void
  } = {},
) {
  const signatureVerify = options.signatureVerify ?? (async () => undefined)
  const timestampVerify = options.timestampVerify ?? (async () => undefined)
  return createPairingServer({
    applicationId: options.applicationId ?? APP_ID,
    port: 0,
    onCandidate,
    ...(options.onRejected !== undefined
      ? { onRejected: options.onRejected }
      : {}),
    signatureVerifier: { verify: vi.fn(signatureVerify) },
    timestampVerifier: { verify: vi.fn(timestampVerify) },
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

  it('reports missing signature headers while still rejecting with 403', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: fixture(),
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Missing Alexa signature headers'])
  })

  it('never produces a candidate for an invalid signature', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      signatureVerify: async () => {
        throw new Error('bad signature secret')
      },
      onRejected: (reason) => rejected.push(reason),
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: fixture(),
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Invalid Alexa request signature'])
  })

  it('never produces a candidate for an invalid timestamp', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      timestampVerify: async () => {
        throw new Error('stale timestamp secret')
      },
      onRejected: (reason) => rejected.push(reason),
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: fixture(),
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Invalid Alexa request timestamp'])
  })

  it('never produces a candidate for the wrong applicationId', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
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
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['applicationId mismatch'])
    expect(rejected.join('\n')).not.toContain('amzn1.ask.skill.other')
  })

  it('reports an invalid JSON body without leaking the body', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: '{"broken":"top-secret-body"',
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Invalid JSON request body'])
    expect(rejected.join('\n')).not.toContain('top-secret-body')
  })

  it('rejects non-JSON content types with 403 without leaking the raw body', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
    const plain = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: {
        ...headers(),
        'content-type': 'text/plain',
      },
      payload: 'top-secret-plain-body',
    })
    expect(plain.statusCode).toBe(403)
    expect(plain.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Missing or non-JSON request body'])
    expect(rejected.join('\n')).not.toContain('top-secret-plain-body')

    const xml = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: {
        ...headers(),
        'content-type': 'application/xml',
      },
      payload: '<secret>top-secret-xml-body</secret>',
    })
    expect(xml.statusCode).toBe(403)
    expect(xml.json()).toEqual({ error: 'pairing_required' })
    expect(rejected).toEqual([
      'Missing or non-JSON request body',
      'Missing or non-JSON request body',
    ])
    expect(rejected.join('\n')).not.toContain('top-secret-xml-body')
  })

  it('reports a missing Alexa userId when the allowlist reason has no userId', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
    const envelope = fixture()
    delete (envelope['context'] as { System: { user?: unknown } }).System.user
    delete (envelope['session'] as { user?: unknown }).user
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: headers(),
      payload: envelope,
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
    expect(rejected).toEqual(['Missing Alexa userId in request'])
  })

  it('keeps HTTP 403 fail-closed when onRejected throws', async () => {
    const candidates: PairingCandidate[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: () => {
        throw new Error('callback failure')
      },
    })
    const response = await server.app.inject({
      method: 'POST',
      url: '/alexa',
      headers: { 'content-type': 'application/json' },
      payload: fixture(),
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'pairing_required' })
    expect(candidates).toHaveLength(0)
  })

  it('emits exactly one candidate per verified unknown-user request', async () => {
    const candidates: PairingCandidate[] = []
    const rejected: string[] = []
    const server = makeServer((candidate) => candidates.push(candidate), {
      onRejected: (reason) => rejected.push(reason),
    })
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
    expect(rejected).toEqual([])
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
