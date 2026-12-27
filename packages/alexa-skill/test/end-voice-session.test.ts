import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { dialogStrings, type BridgeGateway } from '@any-agent-alexa/core'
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

function createGateway(
  endVoiceSession?: (userId: string, deviceId?: string) => Promise<void> | void,
): {
  gateway: BridgeGateway
  endVoiceSession: ReturnType<typeof vi.fn>
} {
  const end = vi.fn(endVoiceSession)
  const gateway: BridgeGateway = {
    ask: vi.fn(async () => ({ outcome: 'error' as const, speechText: '' })),
    confirmPin: vi.fn(async () => ({
      outcome: 'no_pending_approval' as const,
      speechText: '',
    })),
    switchContext: vi.fn(async () => ({ ok: false, speechText: '' })),
    getStatus: vi.fn(async () => ({ found: false, speechText: '' })),
    getResult: vi.fn(async () => ({ found: false, speechText: '' })),
    waitForStatus: vi.fn(async () => ({ found: false, speechText: '' })),
    cancel: vi.fn(async () => ({ cancelled: false, speechText: '' })),
    parseAgentPrompt: vi.fn((transcript: string) => ({ prompt: transcript })),
    startConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    newConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    getActiveContext: vi.fn(async () => ({})),
    clearAgentSession: vi.fn(async () => ({ cleared: false })),
    endVoiceSession: end,
  }
  return { gateway, endVoiceSession: end }
}

describe.each(['es-ES', 'en-US'])('voice session end hook (%s)', (locale) => {
  it.each(['stop', 'amazonCancel', 'sessionEnded'] as const)(
    'ends the voice session on %s',
    async (key) => {
      const { gateway, endVoiceSession } = createGateway()
      const skill = createBridgeSkill(gateway, { defaultLocale: locale })
      const response = await skill.invoke(loadFixture(locale, key))
      expect(endVoiceSession).toHaveBeenCalledWith(
        'amzn1.ask.account.test',
        'amzn1.ask.device.test',
      )
      expect(endSession(response)).toBe(true)
      if (key === 'stop') {
        expect(speechOf(response)).toBe(dialogStrings(locale).goodbye)
      }
    },
  )

  it('still closes the skill when voice-session cleanup fails', async () => {
    const { gateway, endVoiceSession } = createGateway(async () => {
      throw new Error('cleanup failed')
    })
    const skill = createBridgeSkill(gateway, { defaultLocale: locale })
    const stop = await skill.invoke(loadFixture(locale, 'stop'))
    expect(endVoiceSession).toHaveBeenCalledTimes(1)
    expect(endSession(stop)).toBe(true)
    expect(speechOf(stop)).toBe(dialogStrings(locale).goodbye)

    const ended = await skill.invoke(loadFixture(locale, 'sessionEnded'))
    expect(endVoiceSession).toHaveBeenCalledTimes(2)
    expect(endSession(ended)).toBe(true)
  })
})
