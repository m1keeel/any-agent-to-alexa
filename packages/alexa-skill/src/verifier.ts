import type { IncomingHttpHeaders } from 'node:http'
import {
  SkillRequestSignatureVerifier,
  TimestampVerifier,
} from 'ask-sdk-express-adapter'

export interface AlexaVerifyInput {
  rawBody: Buffer
  headers: Record<string, string | string[] | undefined>
  envelope: Record<string, unknown>
}

export interface AlexaVerifyResult {
  ok: boolean
  statusCode?: 401 | 403
  reason?: string
  userId?: string
  applicationId?: string
}

export interface AlexaRequestVerifier {
  verify(input: AlexaVerifyInput): Promise<AlexaVerifyResult>
}

export interface SignatureVerifierLike {
  verify(
    requestEnvelope: string,
    headers: IncomingHttpHeaders,
  ): Promise<void | string>
}

export interface TimestampVerifierLike {
  verify(requestEnvelope: string): Promise<void | string>
}

export interface AskSdkAlexaVerifierOptions {
  applicationId: string
  allowedUserIds: string[]
  devBypassSignature: boolean
  env?: NodeJS.ProcessEnv
  signatureVerifier?: SignatureVerifierLike
  timestampVerifier?: TimestampVerifierLike
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) {
      continue
    }
    if (Array.isArray(value)) {
      return value[0]
    }
    return value
  }
  return undefined
}

function nested(value: unknown, path: string[]): unknown {
  let current: unknown = value
  for (const segment of path) {
    if (current === null || typeof current !== 'object') {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * Fail-closed Alexa request verification:
 * crypto signature + timestamp (always in production), applicationId match and
 * userId allowlist. Dev bypass never suppresses application/user checks.
 */
export class AskSdkAlexaVerifier implements AlexaRequestVerifier {
  private readonly options: AskSdkAlexaVerifierOptions
  private readonly signatureVerifier: SignatureVerifierLike
  private readonly timestampVerifier: TimestampVerifierLike
  private readonly env: NodeJS.ProcessEnv

  constructor(options: AskSdkAlexaVerifierOptions) {
    this.options = options
    this.env = options.env ?? process.env
    this.signatureVerifier =
      options.signatureVerifier ?? new SkillRequestSignatureVerifier()
    this.timestampVerifier =
      options.timestampVerifier ?? new TimestampVerifier()
  }

  async verify(input: AlexaVerifyInput): Promise<AlexaVerifyResult> {
    const production = this.env['NODE_ENV'] === 'production'
    const bypass = this.options.devBypassSignature && !production

    if (!bypass) {
      const certChainUrl = headerValue(input.headers, 'signaturecertchainurl')
      // Alexa now signs with Signature-256 (RSA-SHA256). Keep the legacy
      // `Signature` header as a compatibility fallback, but never rewrite the
      // headers: the ASK verifier must see exactly what Alexa sent.
      const signature =
        headerValue(input.headers, 'signature-256') ??
        headerValue(input.headers, 'signature')
      if (certChainUrl === undefined || signature === undefined) {
        return {
          ok: false,
          statusCode: 401,
          reason: 'Missing Alexa signature headers',
        }
      }

      const body = input.rawBody.toString('utf8')
      try {
        await this.signatureVerifier.verify(
          body,
          input.headers as IncomingHttpHeaders,
        )
      } catch {
        return {
          ok: false,
          statusCode: 401,
          reason: 'Invalid Alexa request signature',
        }
      }
      try {
        await this.timestampVerifier.verify(body)
      } catch {
        return {
          ok: false,
          statusCode: 401,
          reason: 'Invalid Alexa request timestamp',
        }
      }
    }

    const applicationId =
      nested(input.envelope, [
        'context',
        'System',
        'application',
        'applicationId',
      ]) ?? nested(input.envelope, ['session', 'application', 'applicationId'])
    if (
      typeof applicationId !== 'string' ||
      applicationId !== this.options.applicationId
    ) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'applicationId mismatch',
      }
    }

    const userId =
      nested(input.envelope, ['context', 'System', 'user', 'userId']) ??
      nested(input.envelope, ['session', 'user', 'userId'])
    if (
      typeof userId !== 'string' ||
      userId === '' ||
      !this.options.allowedUserIds.includes(userId)
    ) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'userId is not allowed',
        ...(typeof userId === 'string' && userId !== '' ? { userId } : {}),
        applicationId: this.options.applicationId,
      }
    }

    return {
      ok: true,
      userId,
      applicationId,
    }
  }
}
