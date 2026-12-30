import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  dialogMessage,
  extractAgentHint,
  type AgentHintParseResult,
  type AskBridgeInput,
  type AskBridgeResult,
  type BridgeGateway,
  type ConfirmPinInput,
  type ConfirmPinResult,
  type ConversationResetResult,
  type JobCancelResult,
  type JobStatusResult,
  type MatchableEntity,
  type SwitchContextInput,
  type SwitchContextResult,
} from '@any-agent-alexa/core'
import { createBridgeSkill, type AlexaSkill } from '../src/index.js'

type Envelopes = Record<string, Record<string, unknown>>

function loadFixtures(locale: string): Envelopes {
  const url = new URL(
    `../../../tests/fixtures/alexa/${locale}.json`,
    import.meta.url,
  )
  return JSON.parse(readFileSync(url, 'utf8')) as Envelopes
}

interface GatewaySpies {
  gateway: BridgeGateway
  ask: ReturnType<typeof vi.fn>
  switchContext: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  getResult: ReturnType<typeof vi.fn>
  waitForStatus: ReturnType<typeof vi.fn>
  getActiveContext: ReturnType<typeof vi.fn>
  clearAgentSession: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  confirmPin: ReturnType<typeof vi.fn>
  parseAgentPrompt: ReturnType<typeof vi.fn>
  startConversation: ReturnType<typeof vi.fn>
  newConversation: ReturnType<typeof vi.fn>
}

const TEST_AGENTS: MatchableEntity[] = [
  { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
]

function createGateway(locale: string): GatewaySpies {
  const spanish = locale.startsWith('es')
  const ask = vi.fn(
    async (input: AskBridgeInput): Promise<AskBridgeResult> => ({
      outcome: 'completed',
      jobId: 'job-1',
      agentId: input.agentHint ?? 'claude',
      speechText: spanish ? 'Respuesta del agente.' : 'Agent answer.',
    }),
  )
  const parseAgentPrompt = vi.fn((transcript: string): AgentHintParseResult =>
    extractAgentHint(transcript, TEST_AGENTS),
  )
  const startConversation = vi.fn(
    async (): Promise<ConversationResetResult> => ({
      sessionsCleared: 1,
      lastJobCleared: false,
    }),
  )
  const newConversation = vi.fn(async (): Promise<ConversationResetResult> => ({
    sessionsCleared: 1,
    lastJobCleared: true,
  }))
  const switchContext = vi.fn(
    async (_input: SwitchContextInput): Promise<SwitchContextResult> => ({
      ok: true,
      agentId: 'opencode',
      speechText: spanish ? 'Cambiado a OpenCode.' : 'Switched to OpenCode.',
    }),
  )
  const getStatus = vi.fn(async (): Promise<JobStatusResult> => ({
    found: true,
    jobId: 'job-1',
    status: 'running',
    speechText: spanish ? 'Sigue trabajando.' : 'Still working.',
  }))
  const getResult = vi.fn(async (): Promise<JobStatusResult> => ({
    found: true,
    jobId: 'job-1',
    status: 'completed',
    speechText: spanish ? 'El resultado.' : 'The result.',
  }))
  const waitForStatus = vi.fn(async (): Promise<JobStatusResult> => ({
    found: true,
    jobId: 'job-1',
    status: 'running',
    speechText: spanish
      ? 'Sigue trabajando. ¿Seguimos esperando?'
      : 'Still working. Should I keep waiting?',
  }))
  const getActiveContext = vi.fn(async () => ({
    agentId: 'claude',
    agentDisplayName: 'Claude Code',
  }))
  const clearAgentSession = vi.fn(async () => ({ cleared: true }))
  const cancel = vi.fn(async (): Promise<JobCancelResult> => ({
    cancelled: true,
    jobId: 'job-1',
    speechText: spanish ? 'Cancelado.' : 'Cancelled.',
  }))

  const confirmPin = vi.fn(
    async (input: ConfirmPinInput): Promise<ConfirmPinResult> => {
      if (input.pin === '9999') {
        return {
          outcome: 'invalid_pin',
          jobId: 'job-1',
          approvalId: 'approval-1',
          remainingAttempts: 2,
          errorCode: 'PIN_INVALID',
          speechText: spanish
            ? 'PIN incorrecto. Te quedan 2 intentos.'
            : 'Incorrect PIN. You have 2 attempts left.',
        }
      }
      if (input.pin === '0000') {
        return {
          outcome: 'locked_out',
          jobId: 'job-1',
          approvalId: 'approval-1',
          remainingAttempts: 0,
          errorCode: 'PIN_LOCKED_OUT',
          speechText: spanish
            ? 'Demasiados intentos de PIN incorrectos.'
            : 'Too many incorrect PIN attempts.',
        }
      }
      return {
        outcome: 'completed',
        jobId: 'job-1',
        approvalId: 'approval-1',
        speechText: spanish ? 'Hecho con el PIN.' : 'Done with the PIN.',
      }
    },
  )

  return {
    gateway: {
      ask,
      confirmPin,
      switchContext,
      getStatus,
      getResult,
      waitForStatus,
      getActiveContext,
      clearAgentSession,
      cancel,
      parseAgentPrompt,
      startConversation,
      newConversation,
    },
    ask,
    confirmPin,
    switchContext,
    getStatus,
    getResult,
    waitForStatus,
    getActiveContext,
    clearAgentSession,
    cancel,
    parseAgentPrompt,
    startConversation,
    newConversation,
  }
}

function speechOf(response: Record<string, unknown>): string {
  const body = response['response'] as Record<string, unknown> | undefined
  const outputSpeech = body?.['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function endSession(response: Record<string, unknown>): boolean | undefined {
  const body = response['response'] as Record<string, unknown> | undefined
  return body?.['shouldEndSession'] as boolean | undefined
}

const EXPECTED_END: Record<string, boolean> = {
  launch: false,
  askAgent: false,
  switchContext: false,
  newConversation: false,
  status: false,
  result: false,
  cancel: false,
  confirmPin: false,
  help: false,
  stop: true,
  amazonCancel: true,
  fallback: false,
}

const GATEWAY_KEYS = new Set([
  'launch',
  'askAgent',
  'switchContext',
  'newConversation',
  'status',
  'result',
  'cancel',
  'fallback',
])

describe.each(['es-ES', 'es-MX', 'es-US', 'en-US'])(
  'Alexa skill handlers (%s)',
  (locale) => {
    const fixtures = loadFixtures(locale)

    for (const key of Object.keys(fixtures)) {
      it(`handles ${key}`, async () => {
        const spies = createGateway(locale)
        const skill: AlexaSkill = createBridgeSkill(spies.gateway, {
          defaultLocale: locale,
        })
        const response = await skill.invoke(fixtures[key]!)
        const speech = speechOf(response)

        if (key === 'sessionEnded') {
          expect(speech).toBe('')
          expect(endSession(response)).toBe(true)
          return
        }

        expect(speech.length).toBeGreaterThan(0)
        expect(endSession(response)).toBe(EXPECTED_END[key])

        if (!GATEWAY_KEYS.has(key)) {
          expect(spies.ask).not.toHaveBeenCalled()
          expect(spies.switchContext).not.toHaveBeenCalled()
          expect(spies.getStatus).not.toHaveBeenCalled()
          expect(spies.getResult).not.toHaveBeenCalled()
          expect(spies.cancel).not.toHaveBeenCalled()
        }
      })
    }

    it('parses a leading agent name and sends only the clean prompt', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = fixtures['askAgent']!
      const request = envelope['request'] as {
        intent: { slots: Record<string, { value: string }> }
      }
      const rawQuery = request.intent.slots['query']!.value

      await skill.invoke(envelope)

      expect(spies.parseAgentPrompt).toHaveBeenCalledWith(rawQuery, locale)
      expect(spies.ask).toHaveBeenCalledWith(
        expect.objectContaining({
          query: locale.startsWith('es')
            ? 'revisa los tests'
            : 'check the tests',
          agentHint: 'claude',
          locale,
        }),
      )
      const firstCall = spies.ask.mock.calls[0]?.[0] as
        AskBridgeInput | undefined
      expect(firstCall?.query).not.toContain('Claude')
    })

    it('forwards the requesting Echo device id', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      await skill.invoke(fixtures['askAgent']!)
      expect(spies.ask).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'amzn1.ask.device.test' }),
      )
    })

    it('omits deviceId when Alexa does not send one', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['askAgent']!)
      const context = envelope['context'] as {
        System: { device?: unknown }
      }
      delete context.System.device
      await skill.invoke(envelope)
      expect(spies.ask.mock.calls[0]?.[0] as AskBridgeInput).not.toHaveProperty(
        'deviceId',
      )
    })

    it('forwards the Echo device id on PIN confirmation', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      await skill.invoke(fixtures['confirmPin']!)
      expect(spies.confirmPin).toHaveBeenCalledWith(
        expect.objectContaining({
          pin: '1234',
          deviceId: 'amzn1.ask.device.test',
        }),
      )
    })

    it('keeps the active context when the transcript has no agent name', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['askAgent']!)
      const request = envelope['request'] as {
        intent: { slots: Record<string, { value: string }> }
      }
      request.intent.slots['query']!.value = 'check the tests'

      await skill.invoke(envelope)

      const input = spies.ask.mock.calls[0]?.[0] as AskBridgeInput
      expect(input.query).toBe('check the tests')
      expect(input).not.toHaveProperty('agentHint')
    })

    it('passes a fail-closed agent error through unchanged', async () => {
      const spies = createGateway(locale)
      const speech = locale.startsWith('es')
        ? 'Dime qué agente usar, por ejemplo: dile a Claude que revise los tests.'
        : 'Tell me which agent to use, for example: tell Claude to check the tests.'
      spies.ask.mockResolvedValueOnce({
        outcome: 'error',
        errorCode: 'AGENT_NOT_SPECIFIED',
        speechText: speech,
      })
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const response = await skill.invoke(fixtures['askAgent']!)

      expect(speechOf(response)).toBe(speech)
      expect(endSession(response)).toBe(false)
    })

    it('clears stored sessions on LaunchRequest', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const response = await skill.invoke(fixtures['launch']!)

      expect(spies.startConversation).toHaveBeenCalledWith(
        'amzn1.ask.account.test',
        'amzn1.ask.device.test',
      )
      expect(spies.newConversation).not.toHaveBeenCalled()
      expect(endSession(response)).toBe(false)
    })

    it('passes undefined deviceId on LaunchRequest when Alexa omits it', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['launch']!)
      const context = envelope['context'] as {
        System: { device?: unknown }
      }
      delete context.System.device

      await skill.invoke(envelope)

      expect(spies.startConversation).toHaveBeenCalledWith(
        'amzn1.ask.account.test',
        undefined,
      )
    })

    it('returns the live status on LaunchRequest when a job is running', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const response = await skill.invoke(fixtures['launch']!)

      expect(spies.getStatus).toHaveBeenCalledWith(
        'amzn1.ask.account.test',
        locale,
      )
      expect(speechOf(response)).toBe(
        locale.startsWith('es') ? 'Sigue trabajando.' : 'Still working.',
      )
      expect(endSession(response)).toBe(false)
    })

    it('returns the PIN challenge on LaunchRequest when approval is pending', async () => {
      const spies = createGateway(locale)
      const challenge = locale.startsWith('es')
        ? 'Di: confirmo con pin, seguido de tu código.'
        : 'Say: confirm with pin, followed by your code.'
      spies.getStatus.mockResolvedValueOnce({
        found: true,
        jobId: 'job-1',
        status: 'needs_approval',
        speechText: challenge,
      })
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const response = await skill.invoke(fixtures['launch']!)

      expect(speechOf(response)).toBe(challenge)
      expect(endSession(response)).toBe(false)
    })

    it.each([
      { found: false },
      { found: true, status: 'completed', speechText: 'Finished.' },
    ] as const)(
      'returns the welcome greeting when LaunchRequest has no active job',
      async (status) => {
        const spies = createGateway(locale)
        spies.getStatus.mockResolvedValueOnce({
          jobId: 'job-1',
          ...status,
        } as JobStatusResult)
        const skill = createBridgeSkill(spies.gateway, {
          defaultLocale: locale,
          dialogStyle: 'guided',
        })

        const response = await skill.invoke(fixtures['launch']!)

        expect(speechOf(response)).toBe(
          dialogMessage(locale, 'welcome', { agent: 'Claude Code' }),
        )
        expect(endSession(response)).toBe(false)
      },
    )

    it('interpolates the active agent into help, fallback and empty-slot prompts', async () => {
      const spies = createGateway(locale)
      spies.getActiveContext.mockResolvedValue({
        agentId: 'codex',
        agentDisplayName: 'Codex CLI',
      })
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const helpResponse = await skill.invoke(fixtures['help']!)
      expect(speechOf(helpResponse)).toBe(
        dialogMessage(locale, 'help', { agent: 'Codex CLI' }),
      )
      expect(speechOf(helpResponse)).not.toContain('Claude')

      const helpReprompt = (
        helpResponse['response'] as {
          reprompt?: { outputSpeech?: { ssml?: string } }
        }
      ).reprompt?.outputSpeech?.ssml
      expect(helpReprompt).toContain(
        dialogMessage(locale, 'helpReprompt', { agent: 'Codex CLI' }),
      )

      spies.getStatus.mockResolvedValueOnce({ found: false, speechText: '' })
      const fallbackResponse = await skill.invoke(fixtures['fallback']!)
      const fallbackBody = fallbackResponse['response'] as {
        outputSpeech?: { ssml?: string }
        reprompt?: { outputSpeech?: { ssml?: string } }
      }
      expect(fallbackBody.outputSpeech?.ssml).not.toContain('Claude')
      expect(fallbackBody.reprompt?.outputSpeech?.ssml).toContain(
        dialogMessage(locale, 'fallbackReprompt', { agent: 'Codex CLI' }),
      )

      const emptyAsk = structuredClone(fixtures['askAgent']!)
      const askRequest = emptyAsk['request'] as {
        intent: { slots?: Record<string, unknown> }
      }
      if (askRequest.intent.slots !== undefined) {
        delete askRequest.intent.slots['query']
      }
      const emptyAskResponse = await skill.invoke(emptyAsk)
      const emptyAskBody = emptyAskResponse['response'] as {
        reprompt?: { outputSpeech?: { ssml?: string } }
      }
      expect(emptyAskBody.reprompt?.outputSpeech?.ssml).toContain(
        dialogMessage(locale, 'askEmptyReprompt', { agent: 'Codex CLI' }),
      )

      const emptySwitch = structuredClone(fixtures['switchContext']!)
      const switchRequest = emptySwitch['request'] as {
        intent: { slots: Record<string, { value: string }> }
      }
      switchRequest.intent.slots['target']!.value = '   '
      const emptySwitchResponse = await skill.invoke(emptySwitch)
      const emptySwitchBody = emptySwitchResponse['response'] as {
        reprompt?: { outputSpeech?: { ssml?: string } }
      }
      expect(emptySwitchBody.reprompt?.outputSpeech?.ssml).toContain(
        dialogMessage(locale, 'switchEmptyReprompt', { agent: 'Codex CLI' }),
      )
    })

    it('falls back to a grammatical generic phrase when no agent is available', async () => {
      const spies = createGateway(locale)
      spies.getActiveContext.mockRejectedValue(new Error('context unavailable'))
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const generic = locale === 'en-US' ? 'your agent' : 'tu agente'

      const guided = createBridgeSkill(spies.gateway, {
        defaultLocale: locale,
        dialogStyle: 'guided',
      })
      spies.getStatus.mockResolvedValueOnce({ found: false, speechText: '' })
      const guidedResponse = await guided.invoke(fixtures['launch']!)
      expect(speechOf(guidedResponse)).toBe(
        dialogMessage(locale, 'welcome', { agent: generic }),
      )

      const helpResponse = await skill.invoke(fixtures['help']!)
      expect(speechOf(helpResponse)).toBe(
        dialogMessage(locale, 'help', { agent: generic }),
      )
      expect(speechOf(helpResponse)).not.toContain('Claude')
      if (locale.startsWith('es')) {
        expect(speechOf(helpResponse)).not.toContain('a el')
      }
    })

    it('starts an explicit new conversation and keeps the Alexa session open', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })

      const response = await skill.invoke(fixtures['newConversation']!)

      expect(spies.newConversation).toHaveBeenCalledWith(
        'amzn1.ask.account.test',
      )
      expect(spies.startConversation).not.toHaveBeenCalled()
      expect(speechOf(response).length).toBeGreaterThan(0)
      expect(endSession(response)).toBe(false)
    })

    it('forwards SwitchContextIntent target slots as targetHint', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = fixtures['switchContext']!
      const request = envelope['request'] as {
        intent: { slots: Record<string, { value: string }> }
      }
      await skill.invoke(envelope)
      expect(spies.switchContext).toHaveBeenCalledWith(
        expect.objectContaining({
          targetHint: request.intent.slots['target']!.value,
          locale,
        }),
      )
      expect(spies.switchContext.mock.calls[0]?.[0]).not.toHaveProperty(
        'agentHint',
      )
      expect(spies.switchContext.mock.calls[0]?.[0]).not.toHaveProperty(
        'workspaceHint',
      )
    })

    it('reprompts when SwitchContextIntent target is empty', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['switchContext']!)
      const request = envelope['request'] as {
        intent: { slots: Record<string, { value: string }> }
      }
      request.intent.slots['target']!.value = '   '
      const response = await skill.invoke(envelope)
      const body = response['response'] as Record<string, unknown>

      expect(spies.switchContext).not.toHaveBeenCalled()
      expect(body['reprompt']).toBeDefined()
      expect(endSession(response)).toBe(false)
    })

    it('reprompts when an AskAgentIntent has no query', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['askAgent']!)
      const request = envelope['request'] as {
        intent: { slots?: Record<string, unknown> }
      }
      if (request.intent.slots !== undefined) {
        delete request.intent.slots['query']
      }
      const response = await skill.invoke(envelope)
      const body = response['response'] as Record<string, unknown>
      expect(spies.ask).not.toHaveBeenCalled()
      expect(body['reprompt']).toBeDefined()
      expect(endSession(response)).toBe(false)
    })

    it('reprompts when a SwitchContextIntent has no slots', async () => {
      const spies = createGateway(locale)
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const envelope = structuredClone(fixtures['switchContext']!)
      const request = envelope['request'] as {
        intent: { slots?: Record<string, unknown> }
      }
      delete request.intent.slots
      const response = await skill.invoke(envelope)
      const body = response['response'] as Record<string, unknown>
      expect(spies.switchContext).not.toHaveBeenCalled()
      expect(body['reprompt']).toBeDefined()
      expect(endSession(response)).toBe(false)
    })

    it('returns a safe error response when the gateway throws', async () => {
      const spies = createGateway(locale)
      spies.ask.mockRejectedValueOnce(new Error('boom'))
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const response = await skill.invoke(fixtures['askAgent']!)
      expect(speechOf(response).length).toBeGreaterThan(0)
      expect(endSession(response)).toBe(true)
    })
  },
)
