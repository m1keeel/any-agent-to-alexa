import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, type Mock } from 'vitest'
import {
  AskSdkAlexaVerifier,
  type SignatureVerifierLike,
  type TimestampVerifierLike,
} from '../src/index.js'

const APP_ID = 'amzn1.ask.skill.test'
const USER_ID = 'amzn1.ask.account.test'

function fixture(locale = 'es-ES'): Record<string, unknown> {
  const url = new URL(
    `../../../tests/fixtures/alexa/${locale}.json`,
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >
  return all['askAgent']!
}

function bodyOf(envelope: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(envelope), 'utf8')
}

function headers(): Record<string, string> {
  return {
    signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
    signature: 'mock-signature',
  }
}

function headers256(): Record<string, string> {
  return {
    signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
    'signature-256': 'mock-signature-256',
  }
}

function verifier(
  overrides: Partial<ConstructorParameters<typeof AskSdkAlexaVerifier>[0]> = {},
  mocks?: {
    signature?: { verify: Mock<SignatureVerifierLike['verify']> }
    timestamp?: { verify: Mock<TimestampVerifierLike['verify']> }
  },
): AskSdkAlexaVerifier {
  const signature = mocks?.signature ?? {
    verify: vi.fn<SignatureVerifierLike['verify']>(async () => undefined),
  }
  const timestamp = mocks?.timestamp ?? {
    verify: vi.fn<TimestampVerifierLike['verify']>(async () => undefined),
  }
  return new AskSdkAlexaVerifier({
    applicationId: APP_ID,
    allowedUserIds: [USER_ID],
    devBypassSignature: false,
    env: {},
    signatureVerifier: signature,
    timestampVerifier: timestamp,
    ...overrides,
  })
}

describe('AskSdkAlexaVerifier', () => {
  it('rejects missing signature headers with 401', async () => {
    const envelope = fixture()
    const result = await verifier().verify({
      rawBody: bodyOf(envelope),
      headers: {},
      envelope,
    })
    expect(result.ok).toBe(false)
    expect(result.statusCode).toBe(401)
  })

  it('accepts the modern Signature-256 header and forwards headers unchanged', async () => {
    const envelope = fixture()
    const signature = {
      verify: vi.fn<SignatureVerifierLike['verify']>(async () => undefined),
    }
    const timestamp = {
      verify: vi.fn<TimestampVerifierLike['verify']>(async () => undefined),
    }
    const sentHeaders = headers256()
    const result = await verifier(undefined, { signature, timestamp }).verify({
      rawBody: bodyOf(envelope),
      headers: sentHeaders,
      envelope,
    })
    expect(result).toEqual({ ok: true, userId: USER_ID, applicationId: APP_ID })
    expect(signature.verify).toHaveBeenCalledTimes(1)
    expect(signature.verify.mock.calls[0]?.[1]).toEqual(sentHeaders)
  })

  it('rejects a request with only the cert chain URL (no signature)', async () => {
    const envelope = fixture()
    const result = await verifier().verify({
      rawBody: bodyOf(envelope),
      headers: {
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
      },
      envelope,
    })
    expect(result).toMatchObject({ ok: false, statusCode: 401 })
  })

  it('rejects invalid signatures with a sanitized 401 reason', async () => {
    const envelope = fixture()
    const timestamp = {
      verify: vi.fn<TimestampVerifierLike['verify']>(async () => undefined),
    }
    const result = await verifier(undefined, {
      signature: {
        verify: vi.fn(async () => Promise.reject(new Error('bad signature'))),
      },
      timestamp,
    }).verify({
      rawBody: bodyOf(envelope),
      headers: headers(),
      envelope,
    })
    expect(result).toEqual({
      ok: false,
      statusCode: 401,
      reason: 'Invalid Alexa request signature',
    })
    expect(timestamp.verify).not.toHaveBeenCalled()
  })

  it('rejects invalid timestamps with a sanitized 401 reason', async () => {
    const envelope = fixture()
    const result = await verifier(undefined, {
      timestamp: {
        verify: vi.fn(async () =>
          Promise.reject(new Error('stale timestamp secret')),
        ),
      },
    }).verify({
      rawBody: bodyOf(envelope),
      headers: headers(),
      envelope,
    })
    expect(result).toEqual({
      ok: false,
      statusCode: 401,
      reason: 'Invalid Alexa request timestamp',
    })
  })

  it('rejects a wrong applicationId with 403', async () => {
    const envelope = fixture()
    ;(
      envelope['context'] as {
        System: { application: { applicationId: string } }
      }
    ).System.application.applicationId = 'amzn1.ask.skill.other'
    const result = await verifier().verify({
      rawBody: bodyOf(envelope),
      headers: headers(),
      envelope,
    })
    expect(result).toMatchObject({ ok: false, statusCode: 403 })
  })

  it('rejects an unlisted userId with 403 and returns the known user id', async () => {
    const envelope = fixture()
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.intruder'
    const result = await verifier().verify({
      rawBody: bodyOf(envelope),
      headers: headers(),
      envelope,
    })
    expect(result).toMatchObject({
      ok: false,
      statusCode: 403,
      userId: 'amzn1.ask.account.intruder',
      applicationId: APP_ID,
    })
  })

  it('accepts a fully verified request and passes the raw body to crypto verifiers', async () => {
    const envelope = fixture()
    const signature = {
      verify: vi.fn<SignatureVerifierLike['verify']>(async () => undefined),
    }
    const timestamp = {
      verify: vi.fn<TimestampVerifierLike['verify']>(async () => undefined),
    }
    const rawBody = bodyOf(envelope)
    const result = await verifier(undefined, { signature, timestamp }).verify({
      rawBody,
      headers: headers(),
      envelope,
    })
    expect(result).toEqual({ ok: true, userId: USER_ID, applicationId: APP_ID })
    expect(signature.verify).toHaveBeenCalledTimes(1)
    expect(signature.verify.mock.calls[0]?.[0]).toBe(rawBody.toString('utf8'))
    expect(timestamp.verify).toHaveBeenCalledWith(rawBody.toString('utf8'))
  })

  it('looks up headers case-insensitively', async () => {
    const envelope = fixture()
    const signature = {
      verify: vi.fn<SignatureVerifierLike['verify']>(async () => undefined),
    }
    const result = await verifier(undefined, { signature }).verify({
      rawBody: bodyOf(envelope),
      headers: {
        SignatureCertChainUrl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        Signature: 'mock-signature',
      },
      envelope,
    })
    expect(result.ok).toBe(true)
  })

  it('lets dev bypass skip crypto but still enforces appId and allowlist', async () => {
    const envelope = fixture()
    const result = await verifier({ devBypassSignature: true }).verify({
      rawBody: bodyOf(envelope),
      headers: {},
      envelope,
    })
    expect(result.ok).toBe(true)

    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.intruder'
    const denied = await verifier({ devBypassSignature: true }).verify({
      rawBody: bodyOf(envelope),
      headers: {},
      envelope,
    })
    expect(denied.statusCode).toBe(403)
  })

  it('ignores dev bypass in production (fail-closed)', async () => {
    const envelope = fixture()
    const result = await verifier({
      devBypassSignature: true,
      env: { NODE_ENV: 'production' },
    }).verify({
      rawBody: bodyOf(envelope),
      headers: {},
      envelope,
    })
    expect(result).toMatchObject({ ok: false, statusCode: 401 })
  })

  it('fails closed when the allowlist is empty', async () => {
    const envelope = fixture()
    const result = await verifier({ allowedUserIds: [] }).verify({
      rawBody: bodyOf(envelope),
      headers: headers(),
      envelope,
    })
    expect(result).toMatchObject({ ok: false, statusCode: 403 })
  })
})
