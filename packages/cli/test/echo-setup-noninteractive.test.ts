import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AlexacliProviderError,
  type AlexaOutboundProvider,
  type EchoDevice,
} from '@any-agent-alexa/core'
import {
  runEchoBind,
  runEchoDevices,
  runEchoSetup,
} from '../src/commands/echo.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import {
  makeSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import type { JsonRecord } from '../src/setup/planner.js'
import {
  captureIo,
  readConfig,
  scriptedPrompt,
  stubSelect,
  tempDir,
  writeCliConfig,
} from './helpers.js'

const fixture = fileURLToPath(
  new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
)

const DEVICES: EchoDevice[] = [{ name: 'Office' }, { name: 'Kitchen' }]

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function fakeProvider(
  overrides: Partial<AlexaOutboundProvider> = {},
): AlexaOutboundProvider {
  return {
    kind: 'fake',
    healthcheck: async () => ({ ok: true }),
    listDevices: async () => DEVICES,
    speak: async () => undefined,
    command: async () => undefined,
    ask: async () => ({ responseText: '' }),
    ...overrides,
  }
}

function draftFor(dir: string, extra: JsonRecord = {}): JsonRecord {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 3456 },
    localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
    alexa: {
      defaultLocale: 'en-US',
      enabledLocales: ['en-US'],
      invocationNames: {},
    },
    storage: { dbPath: join(dir, 'bridge.db') },
    defaults: {
      agentId: 'generic-cli',
      securityMode: 'read-only',
      jobTimeoutMs: 300000,
    },
    agents: {
      'generic-cli': {
        driver: 'generic-cli',
        displayName: 'Generic CLI',
        aliases: ['generic'],
        enabled: true,
        driverConfig: {
          command: process.execPath,
          argsTemplate: ['-e', 'console.log(process.argv[1])', '{{prompt}}'],
        },
      },
    },
    workspaces: {},
    ...extra,
  }
}

function writeSetupDraft(dir: string, draft: JsonRecord): void {
  writeFileSync(
    join(dir, 'setup.json'),
    serializeSetupState(
      makeSetupState({ stage: 'local_ready', draft, allowedUserIds: [] }),
    ),
  )
}

function envWithFixtureOnPath(dir: string): NodeJS.ProcessEnv {
  const binDir = join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const target = join(binDir, 'alexacli')
  if (!existsSync(target)) {
    symlinkSync(fixture, target)
  }
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
  }
}

describe('non-interactive aata echo setup', () => {
  it('configures a device with proactive notifications in config mode', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    let listCalls = 0
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      device: 'office',
      binary: '/custom/alexacli',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider({
        listDevices: async () => {
          listCalls += 1
          return DEVICES
        },
      }),
    })
    expect(code).toBe(0)
    expect(listCalls).toBe(1)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      nextSteps: string[]
    }
    expect(payload.status).toBe('updated')
    expect(payload.changed).toBe(true)
    expect(payload.nextSteps).toContain(
      `Restart 'aata --config ${configPath} start' for Echo settings to take effect.`,
    )
    const config = readConfig(configPath) as {
      outbound: {
        alexa: {
          enabled: boolean
          provider: string
          binary: string
          mode: string
          defaultDevice?: string
        }
      }
      notifications: {
        enabled: boolean
        channels: Array<{ id: string; type: string; enabled: boolean }>
      }
    }
    expect(config.outbound.alexa).toMatchObject({
      enabled: true,
      provider: 'alexacli',
      binary: '/custom/alexacli',
      mode: 'speak',
      defaultDevice: 'Office',
    })
    expect(config.notifications).toMatchObject({
      enabled: true,
      channels: [{ id: 'echo-default', type: 'alexa-echo', enabled: true }],
    })
  })

  it('configures announce mode without proactive notifications and updates setup.json', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    let listCalls = 0
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      announce: true,
      proactive: false,
      binary: '/custom/alexacli',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider({
        listDevices: async () => {
          listCalls += 1
          return DEVICES
        },
      }),
    })
    expect(code).toBe(0)
    expect(listCalls).toBe(1)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      nextSteps: string[]
    }
    expect(payload.status).toBe('updated')
    expect(payload.changed).toBe(true)
    expect(payload.nextSteps.join('\n')).toContain('setup.json')
    expect(payload.nextSteps.join('\n')).not.toContain("Restart 'aata start'")
    const state = JSON.parse(readFileSync(join(dir, 'setup.json'), 'utf8')) as {
      draft: {
        outbound: {
          alexa: { enabled: boolean; mode: string; defaultDevice?: string }
        }
        notifications: { enabled: boolean; channels: unknown[] }
      }
    }
    expect(state.draft.outbound.alexa).toMatchObject({
      enabled: true,
      mode: 'announce',
      binary: '/custom/alexacli',
    })
    expect(state.draft.outbound.alexa.defaultDevice).toBeUndefined()
    expect(state.draft.notifications).toEqual({ enabled: false, channels: [] })
  })

  it('configures a device in setup mode', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      device: 'Kitchen',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider(),
    })
    expect(code).toBe(0)
    const state = JSON.parse(readFileSync(join(dir, 'setup.json'), 'utf8')) as {
      draft: {
        outbound: {
          alexa: { enabled: boolean; mode: string; defaultDevice: string }
        }
        notifications: { enabled: boolean; channels: unknown[] }
      }
    }
    expect(state.draft.outbound.alexa).toMatchObject({
      enabled: true,
      mode: 'speak',
      defaultDevice: 'Kitchen',
    })
    expect(state.draft.notifications.enabled).toBe(true)
    expect(existsSync(configPath)).toBe(false)
  })

  it('disables Echo outbound without requiring alexacli', async () => {
    const dir = tempDir()
    const draft = draftFor(dir, {
      outbound: {
        alexa: {
          enabled: true,
          provider: 'alexacli',
          binary: 'alexacli',
          mode: 'announce',
        },
      },
      notifications: {
        enabled: true,
        channels: [{ id: 'echo-default', type: 'alexa-echo', enabled: true }],
      },
    })
    writeSetupDraft(dir, draft)
    const capture = captureIo()
    let providerUsed = false
    const code = await runEchoSetup({
      configPath: join(dir, 'config.json'),
      disable: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => false,
      env: {},
      provider: fakeProvider({
        listDevices: async () => {
          providerUsed = true
          throw new Error('must not be called')
        },
      }),
    })
    expect(code).toBe(0)
    expect(providerUsed).toBe(false)
    const state = JSON.parse(readFileSync(join(dir, 'setup.json'), 'utf8')) as {
      draft: {
        outbound: { alexa: { enabled: boolean } }
        notifications: { enabled: boolean; channels: unknown[] }
      }
    }
    expect(state.draft.outbound.alexa.enabled).toBe(false)
    expect(state.draft.notifications).toEqual({ enabled: false, channels: [] })
  })

  it('preserves other notification channels when disabling config-mode Echo', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: true,
        provider: 'alexacli',
        binary: fixture,
        mode: 'speak',
        defaultDevice: 'Office',
      },
      notifications: {
        enabled: true,
        channels: [
          { id: 'echo-default', type: 'alexa-echo', enabled: true },
          {
            id: 'webhook',
            type: 'webhook',
            enabled: true,
            url: 'https://example.test/hook',
          },
        ],
      },
    })
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      disable: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => false,
      env: {},
      provider: fakeProvider(),
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean } }
      notifications: { enabled: boolean; channels: Array<{ id: string }> }
    }
    expect(config.outbound.alexa.enabled).toBe(false)
    expect(config.notifications.enabled).toBe(true)
    expect(config.notifications.channels.map((channel) => channel.id)).toEqual([
      'webhook',
    ])
  })

  it('fails closed with ECHO_MODE_CONFLICT and ECHO_SETUP_FLAGS_REQUIRED', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const before = readFileSync(configPath, 'utf8')

    const disableConflict = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        disable: true,
        device: 'Office',
        json: true,
        io: disableConflict.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(disableConflict.out)).toMatchObject({
      error: { code: 'ECHO_MODE_CONFLICT' },
    })

    const announceConflict = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        announce: true,
        device: 'Office',
        json: true,
        io: announceConflict.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(announceConflict.out)).toMatchObject({
      error: { code: 'ECHO_MODE_CONFLICT' },
    })

    const flagsRequired = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        binary: '/custom/alexacli',
        json: true,
        io: flagsRequired.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(flagsRequired.out)).toMatchObject({
      error: { code: 'ECHO_SETUP_FLAGS_REQUIRED' },
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('fails closed for missing alexacli, auth expiry, and unknown devices', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const before = readFileSync(configPath, 'utf8')

    const missing = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        device: 'Office',
        json: true,
        io: missing.io,
        interactive: false,
        env: {},
        isAvailable: () => false,
        provider: fakeProvider(),
      }),
    ).toBe(1)
    expect(parseJson(missing.out)).toMatchObject({
      error: { code: 'ALEXACLI_NOT_FOUND' },
    })

    const expired = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        device: 'Office',
        json: true,
        io: expired.io,
        interactive: false,
        env: {},
        isAvailable: () => true,
        provider: fakeProvider({
          listDevices: async () => {
            throw new AlexacliProviderError(
              'ALEXACLI_AUTH_EXPIRED',
              'alexacli authentication expired; run "alexacli auth"',
            )
          },
        }),
      }),
    ).toBe(1)
    expect(parseJson(expired.out)).toMatchObject({
      error: { code: 'ALEXACLI_AUTH_EXPIRED' },
    })

    const unknown = captureIo()
    expect(
      await runEchoSetup({
        configPath,
        device: 'Garage',
        json: true,
        io: unknown.io,
        interactive: false,
        env: {},
        isAvailable: () => true,
        provider: fakeProvider(),
      }),
    ).toBe(1)
    const unknownPayload = parseJson(unknown.out) as {
      error: { code: string }
      nextSteps?: string[]
    }
    expect(unknownPayload.error.code).toBe('ECHO_DEVICE_NOT_FOUND')
    expect(unknownPayload.nextSteps?.join('\n')).toContain(
      'Available devices: Office, Kitchen',
    )
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('keeps the interactive wizard working without mode flags in a TTY', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: false,
        provider: 'alexacli',
        binary: fixture,
        mode: 'speak',
      },
      notifications: { enabled: false, channels: [] },
    })
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Apply these changes')) {
          return true
        }
        if (options.message.startsWith('Announce long-running task')) {
          return true
        }
        return options.initialValue ?? false
      },
      select: stubSelect('device:Office'),
    })
    const code = await runEchoSetup({
      configPath,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider(),
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({ status: 'updated' })
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean; defaultDevice: string } }
      notifications: { enabled: boolean; channels: Array<{ id: string }> }
    }
    expect(config.outbound.alexa).toMatchObject({
      enabled: true,
      defaultDevice: 'Office',
    })
    expect(config.notifications.enabled).toBe(true)
    expect(config.notifications.channels[0]?.id).toBe('echo-default')
  })

  it('plans non-interactive --device changes for --dry-run without writing', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const before = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      device: 'Office',
      dryRun: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider(),
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(payload.status).toBe('planned')
    expect(payload.changed).toBe(false)
    expect(payload.actions.length).toBeGreaterThan(0)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('supports --device with --no-proactive and removes echo-default', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: true,
        provider: 'alexacli',
        binary: '/custom/alexacli',
        mode: 'announce',
      },
      notifications: {
        enabled: true,
        channels: [{ id: 'echo-default', type: 'alexa-echo', enabled: true }],
      },
    })
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      device: 'Office',
      proactive: false,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      isAvailable: () => true,
      env: {},
      provider: fakeProvider(),
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      outbound: {
        alexa: {
          enabled: boolean
          mode: string
          defaultDevice?: string
        }
      }
      notifications: { enabled: boolean; channels: unknown[] }
    }
    expect(config.outbound.alexa).toMatchObject({
      enabled: true,
      mode: 'speak',
      defaultDevice: 'Office',
    })
    expect(config.notifications).toEqual({ enabled: false, channels: [] })
  })
})

describe('echo commands on setup.json', () => {
  it('lists devices and binds a device before Echo is configured', async () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = tempDir()
    const env = envWithFixtureOnPath(dir)
    {
      const configPath = join(dir, 'config.json')
      expect(
        await runSetupInit({
          configPath,
          agent: ['generic-cli'],
          locale: ['en-US'],
          yes: true,
          json: true,
          io: captureIo().io,
          interactive: false,
        }),
      ).toBe(0)
      const devicesCapture = captureIo()
      expect(
        await runEchoDevices({
          configPath,
          env,
          json: true,
          io: devicesCapture.io,
          interactive: false,
        }),
      ).toBe(0)
      const devicesPayload = parseJson(devicesCapture.out) as {
        status: string
        data: { devices: Array<{ name: string }> }
      }
      expect(devicesPayload.status).toBe('ready')
      expect(devicesPayload.data.devices.map((device) => device.name)).toEqual([
        'Office',
        'Kitchen',
      ])

      const bindCapture = captureIo()
      expect(
        await runEchoBind({
          configPath,
          askDeviceId: 'amzn1.ask.device.bound',
          device: 'Kitchen',
          env,
          yes: true,
          json: true,
          io: bindCapture.io,
          interactive: false,
        }),
      ).toBe(0)
      const state = JSON.parse(
        readFileSync(join(dir, 'setup.json'), 'utf8'),
      ) as {
        draft: {
          outbound: { alexa: { deviceMap: Record<string, string> } }
        }
      }
      expect(state.draft.outbound.alexa.deviceMap).toEqual({
        'amzn1.ask.device.bound': 'Kitchen',
      })
      expect(existsSync(configPath)).toBe(false)
    }
  })
})
