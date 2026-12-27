import { describe, expect, it, vi } from 'vitest'
import type {
  AlexaOutboundProvider,
  EchoDevice,
  EchoSpeakOptions,
  NotificationEvent,
} from '../src/outbound/contracts.js'
import {
  buildNotificationMessage,
  EchoNotificationChannel,
} from '../src/outbound/echo-channel.js'
import { parseConfig } from '../src/index.js'
import { baseConfigInput } from './helpers.js'

function outboundConfig(mutate?: (outbound: Record<string, unknown>) => void) {
  const input = baseConfigInput()
  const outbound: Record<string, unknown> = {
    enabled: true,
    mode: 'speak',
    defaultDevice: 'Office',
  }
  mutate?.(outbound)
  input['outbound'] = { alexa: outbound }
  return parseConfig(input, {})
}

function fakeProvider(
  impl?: (options: EchoSpeakOptions) => Promise<void>,
): AlexaOutboundProvider & { speak: ReturnType<typeof vi.fn> } {
  const speak = vi.fn(
    impl ??
      (async (_options: EchoSpeakOptions): Promise<void> => {
        await Promise.resolve()
      }),
  )
  return {
    kind: 'fake',
    healthcheck: async () => ({ ok: true }),
    listDevices: async (): Promise<EchoDevice[]> => [],
    speak,
    command: async () => undefined,
    ask: async () => ({ responseText: '' }),
  }
}

function makeEvent(
  overrides: Partial<NotificationEvent> = {},
): NotificationEvent {
  return {
    event: 'job.completed',
    deliveryId: 'del_test',
    timestamp: '2026-12-08T17:01:28.000Z',
    locale: 'en-US',
    job: {
      id: 'job-1',
      userId: 'user-1',
      deviceId: null,
      status: 'completed',
      agentId: 'claude',
      agentDisplayName: 'Claude Code',
      workspaceId: null,
      workspaceDisplayName: null,
      durationMs: 1000,
    },
    message: {
      title: 'Claude Code finished the task',
      spokenText: 'Claude Code finished your task. All tests passed.',
      truncated: false,
    },
    approval: null,
    error: null,
    ...overrides,
  }
}

describe('buildNotificationMessage', () => {
  it('renders every supported locale', () => {
    for (const locale of ['es-ES', 'es-MX', 'es-US'] as const) {
      const message = buildNotificationMessage({
        event: 'job.completed',
        locale,
        agentDisplayName: 'Claude',
        resultText: 'Todo pasó.',
        maxSpokenChars: 300,
        includeResultText: true,
      })
      expect(message.spokenText).toContain('La tarea de Claude se completó.')
      expect(message.title).toBe('Claude completó la tarea')
      expect(message.truncated).toBe(false)
    }
    const english = buildNotificationMessage({
      event: 'job.completed',
      locale: 'en-US',
      agentDisplayName: 'Claude',
      resultText: 'All tests passed.',
      maxSpokenChars: 300,
      includeResultText: true,
    })
    expect(english.spokenText).toBe(
      'Claude finished your task. All tests passed.',
    )
  })

  it('truncates at a sentence boundary within maxSpokenChars', () => {
    const message = buildNotificationMessage({
      event: 'job.completed',
      locale: 'en-US',
      agentDisplayName: 'Claude',
      resultText:
        'The first sentence is short. The second sentence is much longer and keeps going with more detail about the implementation and the tests that were run in the repository.',
      maxSpokenChars: 110,
      includeResultText: true,
    })
    expect(message.truncated).toBe(true)
    expect(message.spokenText.length).toBeLessThanOrEqual(110)
    expect(message.spokenText).toContain('Ask me for the result')
    expect(message.spokenText).toContain('...')
  })

  it('uses discreet wording when result text is disabled', () => {
    const message = buildNotificationMessage({
      event: 'job.completed',
      locale: 'en-US',
      agentDisplayName: 'Claude',
      resultText: 'All tests passed.',
      maxSpokenChars: 300,
      includeResultText: false,
    })
    expect(message.spokenText).toBe(
      "Claude finished your task. Ask me for the result when you're ready.",
    )
    expect(message.truncated).toBe(false)
  })

  it('uses neutral wording for approvals and never reads the summary', () => {
    const message = buildNotificationMessage({
      event: 'job.needs_approval',
      locale: 'es-ES',
      agentDisplayName: 'Claude',
      maxSpokenChars: 300,
      includeResultText: true,
    })
    expect(message.spokenText).toContain('necesita tu aprobación')
    expect(message.spokenText).not.toContain('/etc/passwd')
    expect(message.truncated).toBe(false)
  })

  it('sanitizes failed reasons and caps them', () => {
    const message = buildNotificationMessage({
      event: 'job.failed',
      locale: 'en-US',
      agentDisplayName: 'Claude',
      errorMessage:
        'Error at /Users/me/secret/project/file.ts:42\n```\nstack trace\n```',
      maxSpokenChars: 120,
      includeResultText: true,
    })
    expect(message.spokenText.length).toBeLessThanOrEqual(120)
    expect(message.spokenText).not.toContain('```')
    expect(message.title).toBe('Claude failed the task')
  })
})

describe('EchoNotificationChannel', () => {
  it('prefers a deviceMap entry over the default device', async () => {
    const config = outboundConfig((outbound) => {
      outbound['deviceMap'] = { 'amzn1.ask.device.office': 'Living Room' }
    })
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
    })
    const result = await channel.send(
      makeEvent({
        job: { ...makeEvent().job, deviceId: 'amzn1.ask.device.office' },
      }),
    )
    expect(result).toMatchObject({ status: 'sent', channelType: 'alexa-echo' })
    expect(provider.speak).toHaveBeenCalledWith({
      text: 'Claude Code finished your task. All tests passed.',
      device: 'Living Room',
    })
  })

  it('falls back to the default device and skips without a target', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
    })
    await channel.send(makeEvent())
    expect(provider.speak).toHaveBeenCalledWith({
      text: 'Claude Code finished your task. All tests passed.',
      device: 'Office',
    })

    const noTarget = outboundConfig((outbound) => {
      outbound['enabled'] = false
      delete outbound['defaultDevice']
    })
    const channelNoTarget = new EchoNotificationChannel({
      provider,
      outbound: noTarget.outbound.alexa,
      notifications: noTarget.notifications,
    })
    expect(
      await channelNoTarget.send(
        makeEvent({
          message: {
            title: 'x',
            spokenText: 'x',
            truncated: false,
          },
        }),
      ),
    ).toMatchObject({ status: 'skipped', reason: 'no_target_device' })
  })

  it('uses announce mode without a device', async () => {
    const config = outboundConfig((outbound) => {
      outbound['mode'] = 'announce'
      delete outbound['defaultDevice']
    })
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
    })
    expect(await channel.send(makeEvent())).toMatchObject({ status: 'sent' })
    expect(provider.speak).toHaveBeenCalledWith({
      text: 'Claude Code finished your task. All tests passed.',
      announce: true,
    })
  })

  it('skips during quiet hours', async () => {
    const config = outboundConfig((outbound) => {
      outbound['quietHours'] = {
        enabled: true,
        start: '23:00',
        end: '08:00',
        timezone: 'UTC',
      }
    })
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
      now: () => new Date('2026-01-15T23:30:00Z'),
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'skipped',
      reason: 'quiet_hours',
    })
    expect(provider.speak).not.toHaveBeenCalled()
  })

  it('honors per-channel quiet-hours overrides', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
      channel: {
        id: 'echo-night',
        type: 'alexa-echo',
        enabled: true,
        quietHours: {
          enabled: true,
          start: '22:00',
          end: '07:00',
          timezone: 'UTC',
        },
      },
      now: () => new Date('2026-01-15T22:30:00Z'),
    })
    expect((await channel.send(makeEvent())).reason).toBe('quiet_hours')
  })

  it('isolates provider failures', async () => {
    const config = outboundConfig()
    const provider = fakeProvider(async () => {
      throw new Error('Echo is offline')
    })
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'failed',
      reason: 'Echo is offline',
    })
  })

  it('skips events disabled for the channel', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
      channel: {
        id: 'echo-failures',
        type: 'alexa-echo',
        enabled: true,
        events: ['job.failed'],
      },
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'skipped',
      reason: 'event_not_enabled',
    })
  })

  it('identifies when an Echo channel targets the active voice device', () => {
    const announceConfig = outboundConfig((outbound) => {
      outbound['mode'] = 'announce'
      delete outbound['defaultDevice']
    })
    const announce = new EchoNotificationChannel({
      provider: fakeProvider(),
      outbound: announceConfig.outbound.alexa,
      notifications: announceConfig.notifications,
    })
    expect(announce.targetsActiveVoiceDevice('device-office')).toBe(true)
    expect(announce.targetsActiveVoiceDevice(null)).toBe(true)

    const mappedConfig = outboundConfig((outbound) => {
      outbound['defaultDevice'] = 'Office'
      outbound['deviceMap'] = {
        'device-living': 'Living Room',
      }
    })
    const mapped = new EchoNotificationChannel({
      provider: fakeProvider(),
      outbound: mappedConfig.outbound.alexa,
      notifications: mappedConfig.notifications,
    })
    expect(mapped.targetsActiveVoiceDevice('device-living')).toBe(true)
    expect(mapped.targetsActiveVoiceDevice('device-unknown')).toBe(true)
    expect(mapped.targetsActiveVoiceDevice(null)).toBe(true)

    const otherDevice = new EchoNotificationChannel({
      provider: fakeProvider(),
      outbound: mappedConfig.outbound.alexa,
      notifications: mappedConfig.notifications,
      channel: {
        id: 'echo-kitchen',
        type: 'alexa-echo',
        enabled: true,
        defaultDevice: 'Kitchen',
      },
    })
    expect(otherDevice.targetsActiveVoiceDevice('device-unknown')).toBe(false)
    expect(otherDevice.targetsActiveVoiceDevice(null)).toBe(false)
    expect(otherDevice.targetsActiveVoiceDevice('device-living')).toBe(true)

    const noTarget = outboundConfig((outbound) => {
      outbound['enabled'] = false
      delete outbound['defaultDevice']
    })
    const noTargetChannel = new EchoNotificationChannel({
      provider: fakeProvider(),
      outbound: noTarget.outbound.alexa,
      notifications: noTarget.notifications,
    })
    expect(noTargetChannel.targetsActiveVoiceDevice('device-office')).toBe(
      false,
    )
  })
})

describe('EchoNotificationChannel message rendering', () => {
  it('renders and truncates a raw result passed through an event', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: {
        ...config.notifications,
        maxSpokenChars: 100,
      },
    })
    const result = await channel.send(
      makeEvent({
        message: {
          title: 'ignored',
          spokenText:
            'The first sentence is short. The second sentence keeps going with much more implementation detail than a speaker should read aloud.',
          truncated: false,
        },
      }),
    )
    expect(result.status).toBe('sent')
    const spoken = provider.speak.mock.calls[0]?.[0] as { text: string }
    expect(spoken.text.length).toBeLessThanOrEqual(100)
    expect(spoken.text).toContain('Claude Code finished your task.')
    expect(spoken.text).toContain('Ask me for the result')
  })

  it('applies includeResultText=false to a raw result', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: {
        ...config.notifications,
        includeResultText: false,
      },
    })
    await channel.send(
      makeEvent({
        message: {
          title: 'ignored',
          spokenText: 'Claude Code finished your task. All tests passed.',
          truncated: false,
        },
      }),
    )
    expect(provider.speak).toHaveBeenCalledWith({
      text: "Claude Code finished your task. Ask me for the result when you're ready.",
      device: 'Office',
    })
  })

  it('uses neutral approval wording for a raw summary', async () => {
    const config = outboundConfig()
    const provider = fakeProvider()
    const channel = new EchoNotificationChannel({
      provider,
      outbound: config.outbound.alexa,
      notifications: config.notifications,
    })
    await channel.send(
      makeEvent({
        event: 'job.needs_approval',
        job: { ...makeEvent().job, status: 'needs_approval' },
        message: {
          title: 'ignored',
          spokenText: 'Edit /Users/me/secret/file.ts',
          truncated: false,
        },
      }),
    )
    const spoken = provider.speak.mock.calls[0]?.[0] as { text: string }
    expect(spoken.text).toContain('needs your approval')
    expect(spoken.text).not.toContain('/Users/me')
  })
})
