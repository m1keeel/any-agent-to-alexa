import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AlexacliProviderError,
  type AlexaOutboundProvider,
  type EchoDevice,
  type EchoSpeakOptions,
} from '@any-agent-alexa/core'
import { runSetup } from '../src/commands/setup.js'
import { maybeBindEcho, promptEchoOnboarding } from '../src/setup/echo.js'
import { SETUP_SECTIONS, runSetupPromptJourney } from '../src/setup/prompts.js'
import {
  freePort,
  readConfig,
  scriptedPrompt,
  stubSelect,
  tempDir,
  writeCliConfig,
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

  it('explains alexacli and preselects opt-in when already enabled', async () => {
    let initialValue: boolean | undefined
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Enable proactive Echo')) {
          initialValue = options.initialValue
          return false
        }
        return options.initialValue ?? false
      },
    })
    const result = await promptEchoOnboarding({
      prompt,
      draft: { ...emptyDraft(), outbound: { alexa: { enabled: true } } },
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(result).toEqual({ configured: false })
    expect(initialValue).toBe(true)
    expect(prompt.notes.join('\n')).toContain('5-second synchronous budget')
    expect(prompt.notes.join('\n')).toContain('aata echo')

    const freshPrompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Enable proactive Echo')) {
          initialValue = options.initialValue
          return false
        }
        return false
      },
    })
    await promptEchoOnboarding({
      prompt: freshPrompt,
      draft: emptyDraft(),
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(initialValue).toBe(false)
  })

  it('supports disabling proactive announcements while keeping reverse control', async () => {
    const draft = emptyDraft()
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (
          options.message ===
          'Announce long-running task results and approval requests automatically on Echo?'
        ) {
          return false
        }
        return true
      },
      select: stubSelect('device:Office'),
    })
    const result = await promptEchoOnboarding({
      prompt,
      draft,
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(result.configured).toBe(true)
    expect(draft['outbound']).toMatchObject({
      alexa: { enabled: true, defaultDevice: 'Office' },
    })
    expect(draft['notifications']).toMatchObject({
      enabled: false,
      channels: [],
    })
    expect(prompt.logs.join('\n')).toContain('reverse control')
    expect(prompt.logs.join('\n')).toContain(
      'proactive announcements are disabled',
    )
  })

  it('preserves other notification channels when proactive announcements are disabled', async () => {
    const draft: JsonRecord = {
      version: 1,
      outbound: {},
      notifications: {
        enabled: true,
        channels: [
          {
            id: 'webhook',
            type: 'webhook',
            enabled: true,
            url: 'https://example.test/hook',
          },
          { id: 'echo-default', type: 'alexa-echo', enabled: true },
        ],
      },
    }
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) => {
          if (options.message.startsWith('Announce long-running task')) {
            return false
          }
          return true
        },
        select: stubSelect('device:Office'),
      }),
      draft,
      provider: fakeProvider(),
      isAvailable: () => true,
    })
    expect(result.configured).toBe(true)
    expect(draft['notifications']).toMatchObject({
      enabled: true,
      channels: [{ id: 'webhook', type: 'webhook', enabled: true }],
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
    const prompt = scriptedPrompt({
      confirm: (options) =>
        options.message.startsWith('alexacli authentication')
          ? true
          : options.message.startsWith('Enable proactive')
            ? true
            : true,
      select: stubSelect('device:Office'),
    })
    const result = await promptEchoOnboarding({
      prompt,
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
    expect(prompt.notes.join('\n')).toContain('http://127.0.0.1:8080')
    expect(prompt.notes.join('\n')).toContain('--country')
  })

  it('recovers from an expired session while listing devices', async () => {
    const draft = emptyDraft()
    const calls: string[][] = []
    let listAttempts = 0
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('alexacli authentication')) {
          return true
        }
        return true
      },
      select: stubSelect('device:Kitchen'),
    })
    const result = await promptEchoOnboarding({
      prompt,
      draft,
      provider: fakeProvider({
        listDevices: async () => {
          listAttempts += 1
          if (listAttempts === 1) {
            throw new AlexacliProviderError(
              'ALEXACLI_AUTH_EXPIRED',
              'alexacli authentication expired; run "alexacli auth"',
            )
          }
          return DEVICES
        },
      }),
      isAvailable: () => true,
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(result.configured).toBe(true)
    expect(calls).toEqual([['alexacli', 'auth']])
    expect(listAttempts).toBe(2)
    expect(prompt.notes.join('\n')).toContain('http://127.0.0.1:8080')
    expect(draft['outbound']).toMatchObject({
      alexa: { defaultDevice: 'Kitchen' },
    })
  })

  it('offers auth at most once when the device list still reports expiry', async () => {
    const draft = emptyDraft()
    const calls: string[][] = []
    let authPrompts = 0
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) => {
          if (options.message.startsWith('alexacli authentication')) {
            authPrompts += 1
            return true
          }
          return true
        },
      }),
      draft,
      provider: fakeProvider({
        listDevices: async () => {
          throw new AlexacliProviderError(
            'ALEXACLI_AUTH_EXPIRED',
            'alexacli authentication expired; run "alexacli auth"',
          )
        },
      }),
      isAvailable: () => true,
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(result.configured).toBe(false)
    expect(result.warning).toContain('Cannot list Echo devices')
    expect(authPrompts).toBe(1)
    expect(calls).toEqual([['alexacli', 'auth']])
  })

  it('shows auth troubleshooting hints when alexacli auth fails', async () => {
    const draft = emptyDraft()
    const prompt = scriptedPrompt({
      confirm: () => true,
    })
    const result = await promptEchoOnboarding({
      prompt,
      draft,
      provider: fakeProvider({
        healthResults: [{ ok: false, detail: 'expired' }],
      }),
      isAvailable: () => true,
      runCommand: async () => 1,
    })
    expect(result.configured).toBe(false)
    expect(result.warning).toContain('alexacli auth did not complete')
    expect(prompt.notes.join('\n')).toContain('private/incognito')
    expect(prompt.notes.join('\n')).toContain('Atnr')
  })

  it('treats Ctrl+C at the install confirmation as cancellation without a warning', async () => {
    const draft = emptyDraft()
    const calls: string[][] = []
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) =>
          options.message.startsWith('alexacli is not installed') ? null : true,
      }),
      draft,
      provider: fakeProvider(),
      isAvailable: (binary) => binary === 'brew',
      skipOptInConfirm: true,
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(result).toEqual({ configured: false })
    expect(calls).toEqual([])
    expect(draft['outbound']).toEqual({})
  })

  it('treats Ctrl+C at the auth confirmation as cancellation without a warning', async () => {
    const draft = emptyDraft()
    const calls: string[][] = []
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) =>
          options.message.startsWith('alexacli authentication') ? null : true,
      }),
      draft,
      provider: fakeProvider({
        healthResults: [{ ok: false, detail: 'expired' }],
      }),
      isAvailable: () => true,
      skipOptInConfirm: true,
      runCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(result).toEqual({ configured: false })
    expect(calls).toEqual([])
  })

  it('treats Ctrl+C during auth recovery after device-list expiry as cancellation', async () => {
    const draft = emptyDraft()
    let listAttempts = 0
    const result = await promptEchoOnboarding({
      prompt: scriptedPrompt({
        confirm: (options) =>
          options.message.startsWith('alexacli authentication') ? null : true,
      }),
      draft,
      provider: fakeProvider({
        listDevices: async () => {
          listAttempts += 1
          throw new AlexacliProviderError(
            'ALEXACLI_AUTH_EXPIRED',
            'alexacli authentication expired; run "alexacli auth"',
          )
        },
      }),
      isAvailable: () => true,
      skipOptInConfirm: true,
    })
    expect(result).toEqual({ configured: false })
    expect(listAttempts).toBe(1)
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

describe('Echo setup section selection', () => {
  it('includes Echo in setup sections and summarizes its current status', async () => {
    expect(SETUP_SECTIONS).toContain('Echo')
    const draft = writeCliConfig(tempDir(), {
      outboundAlexa: {
        enabled: true,
        provider: 'alexacli',
        binary: fixture,
        mode: 'speak',
        defaultDevice: 'Office',
      },
    })
    const config = readConfig(draft)
    const prompt = scriptedPrompt({
      multiselect: () => null,
    })
    const result = await runSetupPromptJourney({
      prompt,
      draft: config,
      configPath: draft,
      existingConfig: true,
      detectedAgents: new Set(),
      allowedUserIds: [],
    })
    expect(result.cancelled).toBe(true)
    expect(result.selectedSections).toContain('Echo')
    expect(prompt.notes.join('\n')).toContain(
      'Echo: enabled (speak, default device: Office)',
    )
  })

  it('runs Echo onboarding when only the Echo section is selected', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: false,
        provider: 'alexacli',
        binary: fixture,
        mode: 'speak',
        defaultDevice: 'Office',
      },
      notifications: { enabled: false, channels: [] },
    })
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (
          options.message.startsWith('Enable proactive Echo') ||
          options.message.startsWith('Announce long-running task') ||
          options.message.startsWith('Apply these changes')
        ) {
          return true
        }
        return options.initialValue ?? false
      },
      select: (options) =>
        options.message === 'Default Echo device'
          ? ('device:Kitchen' as never)
          : (options.initialValue ?? options.options[0]?.value ?? null),
      multiselect: (options) =>
        options.message === 'Which sections do you want to review?'
          ? (['Echo'] as never)
          : options.options.map((option) => option.value),
    })
    const io = { out: () => undefined, err: () => undefined }
    const code = await runSetup({
      configPath,
      json: true,
      io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean; defaultDevice: string } }
      notifications: { enabled: boolean; channels: unknown[] }
    }
    expect(config.outbound.alexa).toMatchObject({
      enabled: true,
      defaultDevice: 'Kitchen',
    })
    expect(config.notifications.enabled).toBe(true)
  })

  it('skips Echo onboarding when the Echo section is unchecked', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: false,
        provider: 'alexacli',
        binary: fixture,
        mode: 'speak',
        defaultDevice: 'Office',
      },
      notifications: { enabled: false, channels: [] },
    })
    let echoPrompted = false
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
        if (options.message === 'Allowed Alexa user IDs (comma-separated)') {
          return 'amzn1.ask.account.test'
        }
        return options.defaultValue ?? null
      },
      confirm: (options) => {
        if (options.message.startsWith('Enable proactive Echo')) {
          echoPrompted = true
        }
        if (
          options.message ===
            'Do you already know your Alexa Skill ID and user ID?' ||
          options.message.startsWith('Apply these changes')
        ) {
          return true
        }
        return options.initialValue ?? false
      },
      select: (options) => {
        if (options.message === 'Default Echo device') {
          echoPrompted = true
        }
        if (options.message === 'Default Alexa locale') {
          return 'en-US' as never
        }
        if (options.message === 'Default agent') {
          return 'claude' as never
        }
        if (options.message === 'Default security mode') {
          return 'read-only' as never
        }
        return options.initialValue ?? options.options[0]?.value ?? null
      },
      multiselect: (options) => {
        if (options.message === 'Which sections do you want to review?') {
          return SETUP_SECTIONS.filter(
            (section) => section !== 'Echo',
          ).slice() as never
        }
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
    const code = await runSetup({
      configPath,
      json: true,
      io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(0)
    expect(echoPrompted).toBe(false)
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean } }
    }
    expect(config.outbound.alexa.enabled).toBe(false)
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
