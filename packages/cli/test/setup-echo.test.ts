import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type {
  AlexaOutboundProvider,
  EchoDevice,
  EchoSpeakOptions,
} from '@any-agent-alexa/core'
import { runSetup } from '../src/commands/setup.js'
import { maybeBindEcho, promptEchoOnboarding } from '../src/setup/echo.js'
import {
  freePort,
  readConfig,
  scriptedPrompt,
  stubSelect,
  tempDir,
} from './helpers.js'
import type { JsonRecord } from '../src/setup/planner.js'

const fixture = fileURLToPath(
  new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
)

const DEVICES: EchoDevice[] = [{ name: 'Office' }, { name: 'Kitchen' }]

function fakeProvider(
  overrides: Partial<AlexaOutboundProvider> & {
    healthResults?: Array<{ ok: boolean; detail?: string }>
  } = {},
): AlexaOutboundProvider & { speakCalls: EchoSpeakOptions[] } {
  const speakCalls: EchoSpeakOptions[] = []
  const healthResults = overrides.healthResults ?? [{ ok: true }]
  let healthIndex = 0
  return {
    kind: 'fake',
    healthcheck: async () => {
      const result =
        healthResults[Math.min(healthIndex, healthResults.length - 1)]
      healthIndex += 1
      return result ?? { ok: true }
    },
    listDevices: async () => DEVICES,
    speak: async (options) => {
      speakCalls.push(options)
    },
    command: async () => undefined,
    ask: async () => ({ responseText: '' }),
    speakCalls,
    ...overrides,
  }
}

function emptyDraft(): JsonRecord {
  return { version: 1, outbound: {}, notifications: { channels: [] } }
}

describe('promptEchoOnboarding', () => {
  it('does nothing when the user declines', async () => {
    const draft = emptyDraft()
    const provider = fakeProvider()
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({ confirm: () => false }),
      draft,
      provider,
      isAvailable: () => true,
    })
    expect(result).toEqual({ configured: false })
    expect(draft['outbound']).toEqual({})
  })

  it('enables outbound Echo and a default notification channel', async () => {
    const draft = emptyDraft()
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: () => true,
        select: stubSelect('device:Office'),
      }),
      draft,
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(result.configured).toBe(true)
    expect(draft['outbound']).toMatchObject({
      alexa: {
        enabled: true,
        provider: 'alexacli',
        mode: 'speak',
        defaultDevice: 'Office',
      },
    })
    expect(draft['notifications']).toMatchObject({
      enabled: true,
      channels: [{ id: 'echo-default', type: 'alexa-echo', enabled: true }],
    })
  })

  it('supports announce-only onboarding', async () => {
    const draft = emptyDraft()
    await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: () => true,
        select: stubSelect('announce'),
      }),
      draft,
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(draft['outbound']).toMatchObject({
      alexa: { enabled: true, mode: 'announce' },
    })
    expect((draft['outbound'] as JsonRecord)['alexa']).not.toHaveProperty(
      'defaultDevice',
    )
  })

  it('runs alexacli auth only after explicit confirmation', async () => {
    const draft = emptyDraft()
    const calls: string[][] = []
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) =>
          options.message.startsWith('alexacli authentication')
            ? true
            : options.message.startsWith('Enable proactive')
              ? true
              : true,
        select: stubSelect('device:Office'),
      }),
      draft,
      provider: fakeProvider({
        healthResults: [{ ok: false, detail: 'expired' }, { ok: true }],
      }),
      isAvailable: () => true,
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(calls).toEqual([['alexacli', 'auth']])
    expect(result.configured).toBe(true)
  })

  it('degrades with install instructions when alexacli and brew are missing', async () => {
    const draft = emptyDraft()
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({ confirm: () => true }),
      draft,
      provider: fakeProvider(),
      isAvailable: () => false,
    })
    expect(result.configured).toBe(false)
    expect(result.warning).toContain('brew install buddyh/tap/alexacli')
    expect(draft['outbound']).toEqual({})
  })

  it('installs with Homebrew only after confirmation', async () => {
    const draft = emptyDraft()
    let installed = false
    const calls: string[][] = []
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) => {
          if (options.message.startsWith('alexacli is not installed')) {
            return true
          }
          return true
        },
        select: stubSelect('device:Kitchen'),
      }),
      draft,
      provider: fakeProvider(),
      isAvailable: (binary) =>
        binary === 'brew' || (binary === 'alexacli' && installed),
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        installed = true
        return 0
      },
    })
    expect(calls).toEqual([['brew', 'install', 'buddyh/tap/alexacli']])
    expect(result.configured).toBe(true)
    expect(draft['outbound']).toMatchObject({
      alexa: { defaultDevice: 'Kitchen' },
    })
  })

  it('skips when alexacli cannot list devices', async () => {
    const draft = emptyDraft()
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({ confirm: () => true }),
      draft,
      provider: fakeProvider({
        listDevices: async () => {
          throw new Error('not authenticated')
        },
      }),
      isAvailable: () => true,
    })
    expect(result.configured).toBe(false)
    expect(result.warning).toContain('Cannot list Echo devices')
  })
})

describe('maybeBindEcho', () => {
  it('binds the captured device to the default Echo after confirmation', async () => {
    const draft: JsonRecord = {
      outbound: {
        alexa: {
          enabled: true,
          binary: fixture,
          mode: 'speak',
          defaultDevice: 'Office',
        },
      },
    }
    let message = ''
    const result = await maybeBindEcho({
      prompt: scriptedPrompt({
        confirm: (options) => {
          message = options.message
          return true
        },
      }),
      draft,
      deviceId: 'amzn1.ask.device.office',
      isAvailable: () => true,
      provider: fakeProvider(),
    })
    expect(result.bound).toBe(true)
    expect(message).toContain('Bind this Echo')
    expect(draft['outbound']).toMatchObject({
      alexa: {
        deviceMap: { 'amzn1.ask.device.office': 'Office' },
      },
    })
  })

  it('prompts for an Echo when no default device is configured', async () => {
    const draft: JsonRecord = {
      outbound: { alexa: { enabled: true, binary: fixture, mode: 'speak' } },
    }
    const result = await maybeBindEcho({
      prompt: scriptedPrompt({ select: stubSelect('Kitchen') }),
      draft,
      deviceId: 'amzn1.ask.device.kitchen',
      isAvailable: () => true,
      provider: fakeProvider(),
    })
    expect(result.bound).toBe(true)
    expect(draft['outbound']).toMatchObject({
      alexa: { deviceMap: { 'amzn1.ask.device.kitchen': 'Kitchen' } },
    })
  })

  it('does nothing when outbound Alexa is disabled', async () => {
    const draft: JsonRecord = { outbound: { alexa: { enabled: false } } }
    const result = await maybeBindEcho({
      prompt: scriptedPrompt({ confirm: () => true }),
      draft,
      deviceId: 'amzn1.ask.device.office',
      isAvailable: () => true,
      provider: fakeProvider(),
    })
    expect(result).toEqual({ bound: false })
    expect(draft['outbound']).toEqual({ alexa: { enabled: false } })
  })
})

describe('aata setup Echo onboarding', () => {
  it.skipIf(process.platform === 'win32')(
    'opts in interactively and persists outbound.alexa',
    async () => {
      const dir = tempDir()
      const configPath = join(dir, 'config.json')
      const binDir = tempDir()
      symlinkSync(fixture, join(binDir, 'alexacli'))
      const originalPath = process.env.PATH
      process.env.PATH = `${binDir}:${originalPath ?? ''}`
      try {
        const prompt = scriptedPrompt({
          text: (options) => {
            if (options.message === 'CLI executable') {
              return process.execPath
            }
            if (options.message.startsWith('Argument template')) {
              return JSON.stringify([
                '-e',
                'console.log(process.argv[1])',
                '{{prompt}}',
              ])
            }
            if (options.message === 'Invocation name for en-US') {
              return 'my agent'
            }
            if (options.message.startsWith('Public HTTPS endpoint')) {
              return ''
            }
            if (options.message === 'Alexa Skill ID (applicationId)') {
              return 'amzn1.ask.skill.test'
            }
            if (
              options.message === 'Allowed Alexa user IDs (comma-separated)'
            ) {
              return 'amzn1.ask.account.test'
            }
            return options.defaultValue ?? null
          },
          confirm: (options) => {
            if (options.message.startsWith('Enable proactive Echo')) {
              return true
            }
            if (options.message === 'Apply these changes?') {
              return true
            }
            if (
              options.message ===
              'Do you already know your Alexa Skill ID and user ID?'
            ) {
              return true
            }
            return options.initialValue ?? false
          },
          select: (options) => {
            if (options.message === 'Default Echo device') {
              return 'device:Office' as never
            }
            if (options.message === 'Default Alexa locale') {
              return 'en-US' as never
            }
            if (options.message === 'Output mode') {
              return 'text' as never
            }
            if (options.message === 'Default agent') {
              return 'generic-cli' as never
            }
            if (options.message === 'Default security mode') {
              return 'read-only' as never
            }
            return options.initialValue ?? options.options[0]?.value ?? null
          },
          multiselect: (options) => {
            if (options.message === 'Alexa locales to enable') {
              return ['en-US'] as never
            }
            if (options.message === 'Agent drivers to enable') {
              return ['generic-cli'] as never
            }
            return options.options.map((option) => option.value)
          },
        })
        const io = { out: () => undefined, err: () => undefined }
        expect(
          await runSetup({
            configPath,
            json: true,
            io,
            prompt,
            interactive: true,
          }),
        ).toBe(0)
        const config = readConfig(configPath) as {
          outbound: {
            alexa: { enabled: boolean; defaultDevice: string; mode: string }
          }
          notifications: {
            enabled: boolean
            channels: Array<{ id: string; type: string }>
          }
        }
        expect(config.outbound.alexa).toMatchObject({
          enabled: true,
          defaultDevice: 'Office',
          mode: 'speak',
        })
        expect(config.notifications).toMatchObject({
          enabled: true,
          channels: [expect.objectContaining({ id: 'echo-default' })],
        })
      } finally {
        process.env.PATH = originalPath
      }
    },
  )

  it('auto-binds the captured Echo during setup --resume', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    await runSetup({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      yes: true,
      json: true,
      io: { out: () => undefined, err: () => undefined },
      interactive: false,
    })
    const statePath = join(dir, 'setup.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      draft: {
        server: { port: number }
        outbound?: unknown
        notifications?: unknown
      }
    }
    state.draft.server.port = await freePort()
    state.draft.outbound = {
      alexa: {
        enabled: true,
        provider: 'alexacli',
        binary: fixture,
        timeoutMs: 2000,
        mode: 'speak',
        defaultDevice: 'Office',
        deviceMap: {},
      },
    }
    state.draft.notifications = {
      enabled: true,
      channels: [{ id: 'echo-default', type: 'alexa-echo', enabled: true }],
    }
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)

    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const runPromise = runSetup({
      configPath,
      resume: true,
      applicationId: 'amzn1.ask.skill.test',
      endpointUrl: 'https://voice.example.test/alexa',
      pairingTimeoutMs: 5000,
      pairingSignatureVerifier: { verify: async () => undefined },
      pairingTimestampVerifier: { verify: async () => undefined },
      onPairingListening: listening,
      json: true,
      interactive: true,
      io: { out: () => undefined, err: () => undefined },
      prompt: scriptedPrompt({ confirm: () => true }),
    })
    await ready

    const fixtureUrl = new URL(
      '../../../tests/fixtures/alexa/en-US.json',
      import.meta.url,
    )
    const all = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    const envelope = all['askAgent']!
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.paired'
    ;(
      envelope['context'] as { System: { device: { deviceId: string } } }
    ).System.device.deviceId = 'amzn1.ask.device.resume'
    const port = state.draft.server.port
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(envelope),
    })
    expect(response.status).toBe(403)
    expect(await runPromise).toBe(0)

    const config = readConfig(configPath) as {
      outbound: { alexa: { deviceMap: Record<string, string> } }
    }
    expect(config.outbound.alexa.deviceMap['amzn1.ask.device.resume']).toBe(
      'Office',
    )
  })
})
