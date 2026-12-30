import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dialogMessage,
  dialogStrings,
  message,
  type AskBridgeInput,
  type AskBridgeResult,
  type BridgeGateway,
  type ConfirmPinResult,
  type JobStatusResult,
  type SwitchContextResult,
} from '@any-agent-alexa/core'
import { createBridgeSkill } from '../src/index.js'

type Envelope = Record<string, unknown>

function loadFixture(locale: string, key: string): Envelope {
  const url = new URL(
    `../../../tests/fixtures/alexa/${locale}.json`,
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<string, Envelope>
  return structuredClone(all[key]!)
}

function bodyOf(response: Record<string, unknown>): Record<string, unknown> {
  return response['response'] as Record<string, unknown>
}

function speechOf(response: Record<string, unknown>): string {
  const outputSpeech = bodyOf(response)['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function repromptOf(response: Record<string, unknown>): string {
  const reprompt = bodyOf(response)['reprompt'] as
    Record<string, unknown> | undefined
  const outputSpeech = reprompt?.['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function attributesOf(
  response: Record<string, unknown>,
  previous: Record<string, unknown> = {},
): Record<string, unknown> {
  const attrs = response['sessionAttributes']
  return attrs !== null && typeof attrs === 'object'
    ? (attrs as Record<string, unknown>)
    : previous
}

function intentEnvelope(
  locale: string,
  intent: string,
  attributes: Record<string, unknown> = {},
  slots?: Record<string, { name: string; value: string }>,
): Envelope {
  const envelope = loadFixture(locale, 'askAgent')
  const session = envelope['session'] as Record<string, unknown>
  session['new'] = false
  session['attributes'] = attributes
  const request = envelope['request'] as Record<string, unknown>
  request['requestId'] = `amzn1.echo-api.request.${intent}`
  request['intent'] = {
    name: intent,
    confirmationStatus: 'NONE',
    ...(slots !== undefined ? { slots } : {}),
  }
  return envelope
}

interface GatewayOptions {
  ask?: (input: AskBridgeInput) => Promise<AskBridgeResult>
  switchContext?: () => Promise<SwitchContextResult>
  getStatus?: (
    userId: string,
    locale: string,
    jobId?: string,
  ) => Promise<JobStatusResult>
  waitForStatus?: (input: { jobId?: string }) => Promise<JobStatusResult>
  getActiveContext?: () => Promise<Record<string, unknown>>
  confirmPin?: () => Promise<ConfirmPinResult>
}

function createGateway(options: GatewayOptions = {}): {
  gateway: BridgeGateway
  ask: ReturnType<typeof vi.fn>
  confirmPin: ReturnType<typeof vi.fn>
  switchContext: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  waitForStatus: ReturnType<typeof vi.fn>
  clearAgentSession: ReturnType<typeof vi.fn>
  detachFromVoice: ReturnType<typeof vi.fn>
  getActiveContext: ReturnType<typeof vi.fn>
} {
  const ask = vi.fn(
    options.ask ??
      (async (): Promise<AskBridgeResult> => ({
        outcome: 'completed',
        jobId: 'job-1',
        speechText: 'Agent answer.',
      })),
  )
  const confirmPin = vi.fn(
    options.confirmPin ??
      (async (): Promise<ConfirmPinResult> => ({
        outcome: 'completed',
        jobId: 'job-1',
        speechText: 'PIN accepted.',
      })),
  )
  const switchContext = vi.fn(
    options.switchContext ??
      (async (): Promise<SwitchContextResult> => ({
        ok: true,
        agentId: 'opencode',
        agentDisplayName: 'OpenCode',
        hasExistingSession: false,
        speechText: 'Switched to OpenCode.',
      })),
  )
  const getStatus = vi.fn(
    options.getStatus ??
      (async (): Promise<JobStatusResult> => ({
        found: false,
        speechText: message('en-US', 'noJob'),
      })),
  )
  const waitForStatus = vi.fn(
    options.waitForStatus ??
      (async (): Promise<JobStatusResult> => ({
        found: false,
        speechText: message('en-US', 'noJob'),
      })),
  )
  const clearAgentSession = vi.fn(async () => ({ cleared: true }))
  const detachFromVoice = vi.fn(async () => undefined)
  const getActiveContext = vi.fn(options.getActiveContext ?? (async () => ({})))
  const gateway: BridgeGateway = {
    ask,
    confirmPin,
    switchContext,
    getStatus,
    getResult: vi.fn(async () => ({ found: false, speechText: 'none' })),
    waitForStatus,
    cancel: vi.fn(async () => ({
      cancelled: false,
      speechText: 'cancelled',
    })),
    parseAgentPrompt: vi.fn((transcript: string) => ({ prompt: transcript })),
    startConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    newConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    getActiveContext,
    clearAgentSession,
    detachFromVoice,
  }
  return {
    gateway,
    ask,
    confirmPin,
    switchContext,
    getStatus,
    waitForStatus,
    clearAgentSession,
    detachFromVoice,
    getActiveContext,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe.each(['en-US', 'es-ES'])('live-call handlers (%s)', (locale) => {
  const strings = dialogStrings(locale)

  it('greets briefly in live mode and fully in guided mode', async () => {
    const spies = createGateway()
    const live = createBridgeSkill(spies.gateway, {
      defaultLocale: locale,
      dialogStyle: 'live',
    })
    const response = await live.invoke(loadFixture(locale, 'launch'))
    expect(speechOf(response)).toBe(strings.welcomeLiveNoAgent)
    expect(repromptOf(response)).toBe(strings.welcomeLiveNoAgentReprompt)

    spies.getActiveContext.mockResolvedValueOnce({
      agentId: 'claude',
      agentDisplayName: 'Claude Code',
    })
    const withAgent = await live.invoke(loadFixture(locale, 'launch'))
    expect(speechOf(withAgent)).toBe(
      dialogMessage(locale, 'welcomeLiveAgent', { agent: 'Claude Code' }),
    )
    expect(repromptOf(withAgent)).toBe(strings.liveReprompt)

    const guided = createBridgeSkill(spies.gateway, {
      defaultLocale: locale,
      dialogStyle: 'guided',
    })
    const guidedResponse = await guided.invoke(loadFixture(locale, 'launch'))
    const generic = message(locale, 'genericAgent')
    expect(speechOf(guidedResponse)).toBe(
      dialogMessage(locale, 'welcome', { agent: generic }),
    )
    expect(repromptOf(guidedResponse)).toBe(
      dialogMessage(locale, 'welcomeReprompt', { agent: generic }),
    )
  })

  it('attaches a reprompt to every non-terminal response', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    for (const key of [
      'launch',
      'askAgent',
      'switchContext',
      'newConversation',
      'status',
      'result',
      'cancel',
      'confirmPin',
      'help',
      'fallback',
    ]) {
      const response = await skill.invoke(loadFixture(locale, key))
      expect(bodyOf(response)['shouldEndSession']).toBe(false)
      expect(
        repromptOf(response).length,
        `missing reprompt for ${key}`,
      ).toBeGreaterThan(0)
    }
  })

  it('sets waiting_for_job on pending asks and waits on YesIntent', async () => {
    const spies = createGateway({
      ask: async () => ({
        outcome: 'pending',
        jobId: 'job-9',
        speechText: 'Still working. Should I keep waiting?',
      }),
      waitForStatus: async () => ({
        found: true,
        jobId: 'job-9',
        status: 'completed',
        speechText: 'Final answer.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const askResponse = await skill.invoke(loadFixture(locale, 'askAgent'))
    const attrs = attributesOf(askResponse)
    expect(attrs['pendingAction']).toEqual({
      type: 'waiting_for_job',
      jobId: 'job-9',
    })
    expect(repromptOf(askResponse)).toBe(strings.waitingReprompt)

    const yesResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', attrs),
    )
    expect(spies.waitForStatus).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'amzn1.ask.account.test', locale }),
    )
    expect(speechOf(yesResponse)).toBe('Final answer.')
    expect(attributesOf(yesResponse, attrs)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
    expect(repromptOf(yesResponse)).toBe(strings.liveReprompt)
  })

  it('releases the job with NoIntent and ends the session', async () => {
    const spies = createGateway({
      ask: async () => ({
        outcome: 'pending',
        jobId: 'job-7',
        speechText: 'Still working.',
      }),
      getStatus: async () => ({
        found: true,
        jobId: 'job-7',
        status: 'running',
        speechText: 'Still working.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const askResponse = await skill.invoke(loadFixture(locale, 'askAgent'))
    const attrs = attributesOf(askResponse)
    const response = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', attrs),
    )
    expect(spies.detachFromVoice).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
      'job-7',
    )
    expect(speechOf(response)).toBe(strings.stopWaiting)
    expect(bodyOf(response)['shouldEndSession']).toBe(true)
  })

  it('keeps the session open on NoIntent for a stale waiting job and forwards only a later Yes', async () => {
    const getStatus = vi.fn(
      async (_userId: string, _locale: string, jobId?: string) =>
        jobId === 'job-9'
          ? {
              found: true,
              jobId: 'job-9',
              status: 'completed' as const,
              speechText: 'Final answer.',
            }
          : { found: false, speechText: '' },
    )
    const spies = createGateway({ getStatus })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', {
        pendingAction: { type: 'waiting_for_job', jobId: 'job-9' },
      }),
    )
    expect(spies.getStatus).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
      locale,
      'job-9',
    )
    expect(spies.detachFromVoice).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe('Final answer.')
    expect(repromptOf(response)).toBe(strings.liveReprompt)
    expect(bodyOf(response)['shouldEndSession']).toBe(false)
    const staleAttrs = attributesOf(response)
    expect(staleAttrs['pendingAction']).toEqual({ type: 'agent_followup' })

    await skill.invoke(intentEnvelope(locale, 'AMAZON.YesIntent', staleAttrs))
    expect(spies.ask).toHaveBeenCalledTimes(1)
    expect(
      (spies.ask.mock.calls[0]?.[0] as AskBridgeInput | undefined)?.query,
    ).toBe(strings.yesUtterance)

    const declined = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', staleAttrs),
    )
    expect(spies.ask).toHaveBeenCalledTimes(1)
    expect(speechOf(declined)).toBe(strings.followupDeclined)
    expect(repromptOf(declined)).toBe(strings.liveReprompt)
    expect(bodyOf(declined)['shouldEndSession']).toBe(false)
    expect(attributesOf(declined)['pendingAction']).toBeUndefined()
  })

  it('asks before starting a new session and clears only the target agent on Yes', async () => {
    const spies = createGateway({
      switchContext: async () => ({
        ok: true,
        agentId: 'opencode',
        agentDisplayName: 'OpenCode',
        hasExistingSession: true,
        speechText: 'Switched to OpenCode. New session?',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const switchResponse = await skill.invoke(
      loadFixture(locale, 'switchContext'),
    )
    const attrs = attributesOf(switchResponse)
    expect(attrs['pendingAction']).toEqual({
      type: 'confirm_new_session',
      agentId: 'opencode',
      agentDisplayName: 'OpenCode',
      workspaceId: null,
    })
    expect(repromptOf(switchResponse)).toBe(strings.confirmNewSessionReprompt)

    const yesResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', attrs),
    )
    expect(spies.clearAgentSession).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
      'opencode',
      null,
    )
    expect(speechOf(yesResponse)).toBe(
      dialogMessage(locale, 'newAgentSessionStarted', {
        agent: 'OpenCode',
      }),
    )
    expect(attributesOf(yesResponse, attrs)['pendingAction']).toEqual({
      type: 'agent_followup',
    })

    const noSpies = createGateway({
      switchContext: async () => ({
        ok: true,
        agentId: 'opencode',
        agentDisplayName: 'OpenCode',
        hasExistingSession: true,
        speechText: 'Switched to OpenCode. New session?',
      }),
    })
    const secondSkill = createBridgeSkill(noSpies.gateway, {
      defaultLocale: locale,
    })
    const secondSwitch = await secondSkill.invoke(
      loadFixture(locale, 'switchContext'),
    )
    const noResponse = await secondSkill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', attributesOf(secondSwitch)),
    )
    expect(noSpies.clearAgentSession).not.toHaveBeenCalled()
    expect(speechOf(noResponse)).toBe(
      dialogMessage(locale, 'existingAgentSessionKept', {
        agent: 'OpenCode',
      }),
    )
  })

  it('clears a pending confirm_new_session when a direct ask arrives', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(
        locale,
        'AskAgentIntent',
        {
          pendingAction: {
            type: 'confirm_new_session',
            agentId: 'opencode',
            agentDisplayName: 'OpenCode',
            workspaceId: null,
          },
        },
        {
          query: { name: 'query', value: 'check the tests' },
        },
      ),
    )
    expect(spies.ask).toHaveBeenCalledTimes(1)
    expect(spies.clearAgentSession).not.toHaveBeenCalled()
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
    expect(repromptOf(response)).toBe(strings.liveReprompt)
  })

  it('forwards YesIntent during agent_followup through gateway.ask', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', {
        pendingAction: { type: 'agent_followup' },
      }),
    )
    expect(spies.ask).toHaveBeenCalledTimes(1)
    const input = spies.ask.mock.calls[0]?.[0] as AskBridgeInput
    expect(input.query).toBe(strings.yesUtterance)
    expect(input).not.toHaveProperty('agentHint')
    expect(spies.confirmPin).not.toHaveBeenCalled()
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
  })

  it('declines agent_followup on NoIntent without creating a confirm-write job or PIN prompt', async () => {
    const spies = createGateway({
      getStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'completed',
        speechText: 'Done.',
      }),
      ask: async () => ({
        outcome: 'needs_approval',
        jobId: 'job-pin',
        approvalId: 'approval-1',
        speechText: 'Say confirm with pin and your code.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', {
        pendingAction: { type: 'agent_followup' },
      }),
    )
    expect(spies.ask).not.toHaveBeenCalled()
    expect(spies.confirmPin).not.toHaveBeenCalled()
    expect(spies.waitForStatus).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(strings.followupDeclined)
    expect(repromptOf(response)).toBe(strings.liveReprompt)
    expect(bodyOf(response)['shouldEndSession']).toBe(false)
    expect(attributesOf(response)['pendingAction']).toBeUndefined()
  })

  it.each(['AMAZON.StopIntent', 'AMAZON.CancelIntent'])(
    'closes the session cleanly on %s without asking the gateway',
    async (intent) => {
      const spies = createGateway()
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const response = await skill.invoke(
        intentEnvelope(locale, intent, {
          pendingAction: { type: 'agent_followup' },
        }),
      )
      expect(bodyOf(response)['shouldEndSession']).toBe(true)
      expect(speechOf(response)).toBe(strings.goodbye)
      expect(spies.ask).not.toHaveBeenCalled()
      expect(spies.confirmPin).not.toHaveBeenCalled()
    },
  )

  it.each(['AMAZON.YesIntent', 'AMAZON.NoIntent'])(
    'never resolves needs_approval with %s',
    async (intent) => {
      const spies = createGateway({
        getStatus: async () => ({
          found: true,
          jobId: 'job-1',
          status: 'needs_approval',
          speechText: message(locale, 'statusNeedsApproval', {
            agent: 'Claude Code',
          }),
        }),
      })
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const response = await skill.invoke(
        intentEnvelope(locale, intent, {
          pendingAction: { type: 'agent_followup' },
        }),
      )
      expect(spies.ask).not.toHaveBeenCalled()
      expect(spies.confirmPin).not.toHaveBeenCalled()
      expect(spies.waitForStatus).not.toHaveBeenCalled()
      expect(speechOf(response)).toBe(
        message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
      )
      expect(repromptOf(response)).toBe(strings.confirmPinReprompt)
      expect(bodyOf(response)['shouldEndSession']).toBe(false)
      expect(attributesOf(response)['pendingAction']).toBeUndefined()
    },
  )
})

describe('agent_followup PIN gate', () => {
  it.each(['es-ES', 'en-US'])(
    'forwards Yes through ask so confirm-write preflight still asks for a PIN (%s)',
    async (locale) => {
      const strings = dialogStrings(locale)
      const spies = createGateway({
        ask: async () => ({
          outcome: 'needs_approval',
          jobId: 'job-1',
          approvalId: 'approval-1',
          speechText: message(locale, 'pinRequiredPreflight', {
            agent: 'Claude Code',
          }),
        }),
      })
      const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
      const response = await skill.invoke(
        intentEnvelope(locale, 'AMAZON.YesIntent', {
          pendingAction: { type: 'agent_followup' },
        }),
      )
      expect(spies.ask).toHaveBeenCalledTimes(1)
      const input = spies.ask.mock.calls[0]?.[0] as AskBridgeInput
      expect(input.query).toBe(strings.yesUtterance)
      expect(spies.confirmPin).not.toHaveBeenCalled()
      expect(speechOf(response)).toBe(
        message(locale, 'pinRequiredPreflight', { agent: 'Claude Code' }),
      )
      expect(repromptOf(response)).toBe(strings.confirmPinReprompt)
      expect(bodyOf(response)['shouldEndSession']).toBe(false)
      expect(attributesOf(response)['pendingAction']).toBeUndefined()
    },
  )
})

describe('Wait-on-Check handlers', () => {
  it.each(['StatusIntent', 'ResultIntent'] as const)(
    '%s waits for the job and returns the final answer',
    async (intent) => {
      const spies = createGateway({
        waitForStatus: async () => ({
          found: true,
          jobId: 'job-1',
          status: 'running',
          speechText: 'Claude Code is editing app.ts. Should I keep waiting?',
        }),
      })
      const skill = createBridgeSkill(spies.gateway, {
        defaultLocale: 'en-US',
      })
      const fixtureKey = intent === 'StatusIntent' ? 'status' : 'result'
      const response = await skill.invoke(loadFixture('en-US', fixtureKey))
      expect(spies.waitForStatus).toHaveBeenCalledTimes(1)
      expect(speechOf(response)).toBe(
        'Claude Code is editing app.ts. Should I keep waiting?',
      )
      expect(attributesOf(response)['pendingAction']).toEqual({
        type: 'waiting_for_job',
        jobId: 'job-1',
      })
      expect(repromptOf(response)).toBe(dialogStrings('en-US').waitingReprompt)

      spies.waitForStatus.mockResolvedValueOnce({
        found: true,
        jobId: 'job-1',
        status: 'completed',
        speechText: 'Done.',
      })
      const completed = await skill.invoke(loadFixture('en-US', fixtureKey))
      expect(speechOf(completed)).toBe('Done.')
      expect(attributesOf(completed)['pendingAction']).toEqual({
        type: 'agent_followup',
      })
      expect(repromptOf(completed)).toBe(dialogStrings('en-US').liveReprompt)
    },
  )
})

describe('multi-step progressive responses', () => {
  it('sends at most maxDirectives and skips duplicate speech', async () => {
    vi.useFakeTimers()
    const directives: Array<{ speechText: string }> = []
    const client = {
      sendSpeakDirective: vi.fn(async (input: { speechText: string }) => {
        directives.push(input)
        return true
      }),
    }
    const spies = createGateway({
      ask: (input) =>
        new Promise<AskBridgeResult>((resolve) => {
          input.onProgress?.({
            jobId: 'job-1',
            agentDisplayName: 'Claude',
            speechText: 'Claude is editing app.ts',
          })
          setTimeout(() => {
            input.onProgress?.({
              jobId: 'job-1',
              agentDisplayName: 'Claude',
              speechText: 'Claude is editing app.ts',
            })
          }, 150)
          setTimeout(() => {
            input.onProgress?.({
              jobId: 'job-1',
              agentDisplayName: 'Claude',
              speechText: 'Claude is running commands with pnpm test',
            })
          }, 400)
          setTimeout(() => {
            resolve({
              outcome: 'completed',
              jobId: 'job-1',
              speechText: 'Done.',
            })
          }, 650)
        }),
    })
    const envelope = loadFixture('en-US', 'askAgent')
    const context = envelope['context'] as {
      System: Record<string, unknown>
    }
    context.System['apiEndpoint'] = 'https://api.amazonalexa.com'
    context.System['apiAccessToken'] = 'token'
    const skill = createBridgeSkill(spies.gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: {
        enabled: true,
        delayMs: 100,
        timeoutMs: 500,
        maxDirectives: 2,
        minUpdateIntervalMs: 200,
      },
      progressiveClient: client,
    })
    const promise = skill.invoke(envelope)
    await vi.advanceTimersByTimeAsync(1000)
    const response = await promise
    expect(speechOf(response)).toBe('Done.')
    expect(directives).toHaveLength(2)
    expect(directives.map((entry) => entry.speechText)).toEqual([
      'Claude is editing app.ts',
      'Claude is running commands with pnpm test',
    ])
  })

  it('respects maxDirectives: 1 and never fires after the turn settles', async () => {
    vi.useFakeTimers()
    const directives: Array<{ speechText: string }> = []
    const client = {
      sendSpeakDirective: vi.fn(async (input: { speechText: string }) => {
        directives.push(input)
        return true
      }),
    }
    const spies = createGateway({
      ask: (input) =>
        new Promise<AskBridgeResult>((resolve) => {
          input.onProgress?.({
            jobId: 'job-1',
            agentDisplayName: 'Claude',
            speechText: 'Claude is editing app.ts',
          })
          setTimeout(() => {
            input.onProgress?.({
              jobId: 'job-1',
              agentDisplayName: 'Claude',
              speechText: 'Claude is reading README.md',
            })
          }, 300)
          setTimeout(() => {
            resolve({
              outcome: 'completed',
              jobId: 'job-1',
              speechText: 'Done.',
            })
          }, 500)
        }),
    })
    const envelope = loadFixture('en-US', 'askAgent')
    const context = envelope['context'] as {
      System: Record<string, unknown>
    }
    context.System['apiEndpoint'] = 'https://api.amazonalexa.com'
    context.System['apiAccessToken'] = 'token'
    const skill = createBridgeSkill(spies.gateway, {
      defaultLocale: 'en-US',
      progressiveResponse: {
        enabled: true,
        delayMs: 50,
        timeoutMs: 500,
        maxDirectives: 1,
        minUpdateIntervalMs: 100,
      },
      progressiveClient: client,
    })
    const promise = skill.invoke(envelope)
    await vi.advanceTimersByTimeAsync(600)
    await promise
    await vi.advanceTimersByTimeAsync(1000)
    expect(directives).toHaveLength(1)
    expect(directives[0]?.speechText).toBe('Claude is editing app.ts')
  })
})
