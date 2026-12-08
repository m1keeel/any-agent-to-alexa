import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type {
  AskBridgeInput,
  AskBridgeResult,
  BridgeGateway,
  ConfirmPinInput,
  ConfirmPinResult,
} from '@any-agent-alexa/core'
import {
  HttpProgressiveResponseClient,
  createBridgeSkill,
  type ProgressiveResponseClient,
} from '../src/index.js'

type Envelope = Record<string, unknown>

function loadFixture(locale: string, key: string): Envelope {
  const url = new URL(
    `../../../tests/fixtures/alexa/${locale}.json`,
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<string, Envelope>
  return structuredClone(all[key]!)
}

function speechOf(response: Record<string, unknown>): string {
  const body = response['response'] as Record<string, unknown> | undefined
  const outputSpeech = body?.['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function bodyOf(response: Record<string, unknown>): Record<string, unknown> {
  return response['response'] as Record<string, unknown>
}

function gatewayWithAsk(
  ask: (input: AskBridgeInput) => Promise<AskBridgeResult>,
  confirmPin?: (input: ConfirmPinInput) => Promise<ConfirmPinResult>,
): BridgeGateway {
  return {
    ask: vi.fn(ask),
    confirmPin: vi.fn(
      confirmPin ??
        (async (): Promise<ConfirmPinResult> => ({
          outcome: 'completed',
          speechText: 'Done.',
        })),
    ),
    switchContext: vi.fn(),
    getStatus: vi.fn(),
    getResult: vi.fn(),
    cancel: vi.fn(),
    parseAgentPrompt: vi.fn((transcript: string) => ({ prompt: transcript })),
    startConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    newConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
  } as unknown as BridgeGateway
}

function progressiveEnvelope(): Envelope {
  const envelope = loadFixture('en-US', 'askAgent')
  const context = envelope['context'] as Record<string, unknown>
  const system = context['System'] as Record<string, unknown>
  system['apiEndpoint'] = 'https://api.amazonalexa.com'
  system['apiAccessToken'] = 'api-access-token'
  return envelope
}

describe('HttpProgressiveResponseClient', () => {
  it('posts a VoicePlayer.Speak directive', async () => {
    let capturedUrl = ''
    let capturedInit: RequestInit | undefined
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url)
        capturedInit = init
        return new Response('{}', { status: 200 })
      },
    )
    const client = new HttpProgressiveResponseClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 500,
    })
    const ok = await client.sendSpeakDirective({
      apiEndpoint: 'https://api.amazonalexa.com/',
      apiAccessToken: 'token-1',
      requestId: 'request-1',
      speechText: 'Asking Claude, one moment.',
    })

    expect(ok).toBe(true)
    expect(capturedUrl).toBe('https://api.amazonalexa.com/v1/directives')
    const headers = capturedInit?.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer token-1')
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      header: { requestId: 'request-1' },
      directive: {
        type: 'VoicePlayer.Speak',
        speech: 'Asking Claude, one moment.',
      },
    })
  })

  it('returns false instead of throwing on failures and timeouts', async () => {
    const nonOk = new HttpProgressiveResponseClient({
      fetchImpl: (async () =>
        new Response('nope', { status: 500 })) as unknown as typeof fetch,
    })
    expect(
      await nonOk.sendSpeakDirective({
        apiEndpoint: 'https://api.amazonalexa.com',
        apiAccessToken: 'token',
        requestId: 'request',
        speechText: 'hello',
      }),
    ).toBe(false)

    const network = new HttpProgressiveResponseClient({
      fetchImpl: (async () => {
        throw new Error('network down')
      }) as unknown as typeof fetch,
    })
    expect(
      await network.sendSpeakDirective({
        apiEndpoint: 'https://api.amazonalexa.com',
        apiAccessToken: 'token',
        requestId: 'request',
        speechText: 'hello',
      }),
    ).toBe(false)

    const timeout = new HttpProgressiveResponseClient({
      timeoutMs: 50,
      fetchImpl: (() =>
        new Promise<Response>(() => undefined)) as unknown as typeof fetch,
    })
    expect(
      await timeout.sendSpeakDirective({
        apiEndpoint: 'https://api.amazonalexa.com',
        apiAccessToken: 'token',
        requestId: 'request',
        speechText: 'hello',
      }),
    ).toBe(false)
  })

  it('ignores missing directive fields', async () => {
    const fetchImpl = vi.fn()
    const client = new HttpProgressiveResponseClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(
      await client.sendSpeakDirective({
        apiEndpoint: '',
        apiAccessToken: 'token',
        requestId: 'request',
        speechText: 'hello',
      }),
    ).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('AskAgentIntent progressive responses', () => {
  it('sends one VoicePlayer.Speak directive when the gateway is still running', async () => {
    const directives: Parameters<
      ProgressiveResponseClient['sendSpeakDirective']
    >[0][] = []
    const client: ProgressiveResponseClient = {
      async sendSpeakDirective(input) {
        directives.push(input)
        return true
      },
    }
    const gateway = gatewayWithAsk(async (input) => {
      input.onProgress?.({
        jobId: 'job-1',
        agentDisplayName: 'Claude Code',
        speechText: 'Claude Code is running a terminal command',
      })
      await new Promise((resolve) => setTimeout(resolve, 60))
      return {
        outcome: 'pending',
        jobId: 'job-1',
        speechText: 'Still working.',
      }
    })

    const skill = createBridgeSkill(gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: { enabled: true, delayMs: 10, timeoutMs: 500 },
      progressiveClient: client,
    })
    const response = await skill.invoke(progressiveEnvelope())

    expect(speechOf(response)).toBe('Still working.')
    expect(directives).toHaveLength(1)
    expect(directives[0]).toEqual({
      apiEndpoint: 'https://api.amazonalexa.com',
      apiAccessToken: 'api-access-token',
      requestId: 'amzn1.echo-api.request.test',
      speechText: 'Claude Code is running a terminal command',
    })
  })

  it('does not send a directive when ask() finishes before the delay', async () => {
    const client = { sendSpeakDirective: vi.fn(async () => true) }
    const gateway = gatewayWithAsk(async () => ({
      outcome: 'completed',
      jobId: 'job-1',
      speechText: 'Fast answer.',
    }))
    const skill = createBridgeSkill(gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: { enabled: true, delayMs: 30, timeoutMs: 500 },
      progressiveClient: client,
    })
    const response = await skill.invoke(progressiveEnvelope())
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(speechOf(response)).toBe('Fast answer.')
    expect(client.sendSpeakDirective).not.toHaveBeenCalled()
  })

  it('does not send a directive when progressive responses are disabled', async () => {
    const client = { sendSpeakDirective: vi.fn(async () => true) }
    const gateway = gatewayWithAsk(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { outcome: 'pending', speechText: 'Working.' }
    })
    const skill = createBridgeSkill(gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: { enabled: false, delayMs: 5, timeoutMs: 500 },
      progressiveClient: client,
    })
    await skill.invoke(progressiveEnvelope())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.sendSpeakDirective).not.toHaveBeenCalled()
  })

  it('never lets progressive-response failures break the turn', async () => {
    const gateway = gatewayWithAsk(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { outcome: 'completed', speechText: 'Answer despite failure.' }
    })
    const skill = createBridgeSkill(gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: { enabled: true, delayMs: 5, timeoutMs: 50 },
      progressiveClient: new HttpProgressiveResponseClient({
        timeoutMs: 50,
        fetchImpl: (async () => {
          throw new Error('directive endpoint down')
        }) as unknown as typeof fetch,
      }),
    })
    const response = await skill.invoke(progressiveEnvelope())
    expect(speechOf(response)).toBe('Answer despite failure.')
  })
})

describe('ConfirmPinIntent handler', () => {
  it.each(['es-ES', 'es-MX', 'en-US'])(
    'passes the slot value to the gateway (%s)',
    async (locale) => {
      const confirmPin = vi.fn(
        async (_input: ConfirmPinInput): Promise<ConfirmPinResult> => ({
          outcome: 'completed',
          jobId: 'job-1',
          speechText: locale.startsWith('es')
            ? 'Tarea completada.'
            : 'Task completed.',
        }),
      )
      const gateway = gatewayWithAsk(
        async () => ({ outcome: 'completed', speechText: 'unused' }),
        confirmPin,
      )
      const skill = createBridgeSkill(gateway, { defaultLocale: locale })
      const response = await skill.invoke(loadFixture(locale, 'confirmPin'))

      expect(confirmPin).toHaveBeenCalledWith({
        userId: 'amzn1.ask.account.test',
        locale,
        pin: '1234',
        deviceId: 'amzn1.ask.device.test',
      })
      expect(speechOf(response)).toBe(
        locale.startsWith('es') ? 'Tarea completada.' : 'Task completed.',
      )
      expect(bodyOf(response)['shouldEndSession']).toBe(false)
    },
  )

  it.each(['es-ES', 'es-MX', 'en-US'])(
    'reprompts when the PIN slot is missing (%s)',
    async (locale) => {
      const confirmPin = vi.fn()
      const gateway = gatewayWithAsk(
        async () => ({ outcome: 'completed', speechText: 'unused' }),
        confirmPin,
      )
      const skill = createBridgeSkill(gateway, { defaultLocale: locale })
      const envelope = loadFixture(locale, 'confirmPin')
      const request = envelope['request'] as {
        intent: { slots?: Record<string, unknown> }
      }
      delete request.intent.slots
      const response = await skill.invoke(envelope)

      expect(confirmPin).not.toHaveBeenCalled()
      expect(bodyOf(response)['reprompt']).toBeDefined()
      expect(speechOf(response).length).toBeGreaterThan(0)
      expect(bodyOf(response)['shouldEndSession']).toBe(false)
    },
  )

  it('speaks invalid PIN and lockout results unchanged', async () => {
    const invalid = await (async () => {
      const gateway = gatewayWithAsk(
        async () => ({ outcome: 'completed', speechText: 'unused' }),
        async () => ({
          outcome: 'invalid_pin',
          jobId: 'job-1',
          remainingAttempts: 1,
          errorCode: 'PIN_INVALID',
          speechText: 'Incorrect PIN. You have 1 attempts left.',
        }),
      )
      return await createBridgeSkill(gateway, {
        defaultLocale: 'en-US',
      }).invoke(loadFixture('en-US', 'confirmPin'))
    })()
    expect(speechOf(invalid)).toBe('Incorrect PIN. You have 1 attempts left.')

    const locked = await (async () => {
      const gateway = gatewayWithAsk(
        async () => ({ outcome: 'completed', speechText: 'unused' }),
        async () => ({
          outcome: 'locked_out',
          jobId: 'job-1',
          remainingAttempts: 0,
          errorCode: 'PIN_LOCKED_OUT',
          speechText: 'Too many incorrect PIN attempts.',
        }),
      )
      return await createBridgeSkill(gateway, {
        defaultLocale: 'es-ES',
      }).invoke(loadFixture('es-ES', 'confirmPin'))
    })()
    expect(speechOf(locked)).toBe('Too many incorrect PIN attempts.')
  })
})
