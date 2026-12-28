import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SqliteStore, type AlexaOutboundProvider } from '@any-agent-alexa/core'
import {
  runEchoAsk,
  runEchoBind,
  runEchoCommand,
  runEchoDevices,
  runEchoSetup,
  runEchoSpeak,
} from '../src/commands/echo.js'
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
const originalScenario = process.env.AATA_ALEXACLI_SCENARIO
const originalLog = process.env.AATA_ALEXACLI_LOG

function parseJson(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function outbound(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    enabled: true,
    provider: 'alexacli',
    binary: fixture,
    timeoutMs: 2000,
    mode: 'speak',
    defaultDevice: 'Office',
    deviceMap: { 'amzn1.ask.device.kitchen': 'Kitchen' },
    ...overrides,
  }
}

function argsFrom(logPath: string): string[][] {
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
}

function recordingProvider(): {
  provider: AlexaOutboundProvider
  calls: {
    listDevices: number
    speak: number
    command: number
    ask: number
  }
} {
  const calls = { listDevices: 0, speak: 0, command: 0, ask: 0 }
  return {
    provider: {
      kind: 'fake',
      healthcheck: async () => ({ ok: true }),
      listDevices: async () => {
        calls.listDevices += 1
        return []
      },
      speak: async () => {
        calls.speak += 1
      },
      command: async () => {
        calls.command += 1
      },
      ask: async () => {
        calls.ask += 1
        return { responseText: 'unexpected' }
      },
    },
    calls,
  }
}

beforeEach(() => {
  delete process.env.AATA_ALEXACLI_SCENARIO
})

afterEach(() => {
  if (originalScenario === undefined) {
    delete process.env.AATA_ALEXACLI_SCENARIO
  } else {
    process.env.AATA_ALEXACLI_SCENARIO = originalScenario
  }
  if (originalLog === undefined) {
    delete process.env.AATA_ALEXACLI_LOG
  } else {
    process.env.AATA_ALEXACLI_LOG = originalLog
  }
})

describe('aata echo devices', () => {
  it('lists devices and marks the default and bound Echoes', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const capture = captureIo()
    expect(
      await runEchoDevices({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const result = parseJson(capture.out) as {
      status: string
      data: { devices: Array<Record<string, unknown>> }
    }
    expect(result.status).toBe('ready')
    expect(result.data.devices).toEqual([
      expect.objectContaining({
        name: 'Office',
        isDefault: true,
        boundAskDeviceIds: [],
      }),
      expect.objectContaining({
        name: 'Kitchen',
        isDefault: false,
        boundAskDeviceIds: ['amzn1.ask.device.kitchen'],
      }),
    ])
  })

  it('lists devices in an unconfigured state before setup init', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    expect(
      await runEchoDevices({
        configPath,
        binary: fixture,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const result = parseJson(capture.out) as {
      status: string
      configPath: string
      data: { devices: Array<Record<string, unknown>> }
    }
    expect(result.status).toBe('ready')
    expect(result.configPath).toBe(configPath)
    expect(result.data.devices).toEqual([
      expect.objectContaining({
        name: 'Office',
        isDefault: false,
        boundAskDeviceIds: [],
      }),
      expect.objectContaining({
        name: 'Kitchen',
        isDefault: false,
        boundAskDeviceIds: [],
      }),
    ])
  })

  it('fails closed on invalid config without listing devices', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    writeFileSync(configPath, '{ invalid json\n')
    let listCalls = 0
    const capture = captureIo()
    expect(
      await runEchoDevices({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
        provider: {
          kind: 'fake',
          healthcheck: async () => ({ ok: true }),
          listDevices: async () => {
            listCalls += 1
            return []
          },
          speak: async () => undefined,
          command: async () => undefined,
          ask: async () => ({ responseText: '' }),
        },
      }),
    ).toBe(1)
    expect(listCalls).toBe(0)
    const result = parseJson(capture.out) as {
      status: string
      error: { code: string }
    }
    expect(result.status).toBe('error')
    expect(result.error.code).toBe('CONFIG_INVALID_JSON')
  })

  it('fails actionably when the alexacli binary is missing', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ binary: join(dir, 'missing-alexacli') }),
    })
    const capture = captureIo()
    expect(
      await runEchoDevices({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(1)
    const result = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(result.error.code).toBe('ALEXACLI_NOT_FOUND')
    expect(result.error.message).toContain('alexacli binary not found')
  })
})

describe('aata echo speak/command/ask', () => {
  it('speaks on the default device and announces on request', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'calls.log')
    process.env.AATA_ALEXACLI_LOG = logPath
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })

    const capture = captureIo()
    expect(
      await runEchoSpeak({
        configPath,
        text: 'Dinner is ready',
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runEchoSpeak({
        configPath,
        text: 'Hello everyone',
        announce: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(argsFrom(logPath)).toEqual([
      ['speak', 'Dinner is ready', '-d', 'Office'],
      ['speak', 'Hello everyone', '--announce'],
    ])
  })

  it('requires text and a target device', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ defaultDevice: undefined }),
    })
    const noText = captureIo()
    expect(
      await runEchoSpeak({
        configPath,
        text: '   ',
        json: true,
        io: noText.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(
      (parseJson(noText.out) as { error: { code: string } }).error.code,
    ).toBe('ECHO_TEXT_REQUIRED')

    const noDevice = captureIo()
    expect(
      await runEchoSpeak({
        configPath,
        text: 'Hello',
        json: true,
        io: noDevice.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(
      (parseJson(noDevice.out) as { error: { code: string } }).error.code,
    ).toBe('ECHO_DEVICE_REQUIRED')
  })

  it('sends a command and prints the ask response', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'calls.log')
    process.env.AATA_ALEXACLI_LOG = logPath
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })

    const commandCapture = captureIo()
    expect(
      await runEchoCommand({
        configPath,
        text: 'turn off the lights',
        device: 'Kitchen',
        json: true,
        io: commandCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const askCapture = captureIo()
    expect(
      await runEchoAsk({
        configPath,
        text: 'what time is it',
        device: 'Kitchen',
        json: true,
        io: askCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const askResult = parseJson(askCapture.out) as {
      data: { responseText: string }
    }
    expect(askResult.data.responseText).toBe('It is noon.')
    expect(argsFrom(logPath)).toEqual([
      ['command', 'turn off the lights', '-d', 'Kitchen'],
      ['ask', 'what time is it', '-d', 'Kitchen', '--json'],
    ])
  })
})

describe('aata echo setup', () => {
  it('reconfigures Echo outbound settings interactively', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false, defaultDevice: 'Office' }),
      notifications: { enabled: false, channels: [] },
    })
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Apply these changes')) {
          return true
        }
        return options.initialValue ?? false
      },
      select: stubSelect('device:Kitchen'),
    })
    const code = await runEchoSetup({
      configPath,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(0)
    const result = parseJson(capture.out) as {
      status: string
      changed: boolean
      nextSteps: string[]
    }
    expect(result.status).toBe('updated')
    expect(result.changed).toBe(true)
    expect(result.nextSteps).toContain(
      `Restart 'aata --config ${configPath} start' for Echo settings to take effect.`,
    )
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean; defaultDevice: string } }
      notifications: {
        enabled: boolean
        channels: Array<{ id: string; type: string }>
      }
    }
    expect(config.outbound.alexa).toMatchObject({
      enabled: true,
      defaultDevice: 'Kitchen',
      mode: 'speak',
    })
    expect(config.notifications).toMatchObject({
      enabled: true,
      channels: [expect.objectContaining({ id: 'echo-default' })],
    })
    expect(prompt.notes.join('\n')).not.toContain('5-second synchronous budget')
  })

  it('supports disabling proactive announcements', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
      notifications: { enabled: false, channels: [] },
    })
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Announce long-running task')) {
          return false
        }
        if (options.message.startsWith('Apply these changes')) {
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
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean } }
      notifications: { enabled: boolean; channels: unknown[] }
    }
    expect(config.outbound.alexa.enabled).toBe(true)
    expect(config.notifications).toEqual({ enabled: false, channels: [] })
    expect(prompt.logs.join('\n')).toContain('reverse control')
  })

  it('plans changes for --dry-run without writing config.json', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
      notifications: { enabled: false, channels: [] },
    })
    const before = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      device: 'Office',
      dryRun: true,
      json: true,
      io: capture.io,
      interactive: true,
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

  it('refuses --dry-run in a TTY without mode flags instead of entering the wizard', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
      notifications: { enabled: false, channels: [] },
    })
    const before = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: () => true,
      select: stubSelect('device:Office'),
    })
    const code = await runEchoSetup({
      configPath,
      dryRun: true,
      io: capture.io,
      prompt,
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: true } as unknown as NodeJS.WriteStream,
      stderr: { isTTY: true } as unknown as NodeJS.WriteStream,
    })
    expect(code).toBe(1)
    expect(capture.err.join('\n')).toContain('ECHO_SETUP_FLAGS_REQUIRED')
    expect(prompt.logs).toEqual([])
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('applies --yes on a TTY after prompting without plan confirmation', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
      notifications: { enabled: false, channels: [] },
    })
    const capture = captureIo()
    let planConfirmed = false
    const prompt = scriptedPrompt({
      confirm: (options) => {
        if (options.message.startsWith('Apply these changes')) {
          planConfirmed = true
          return false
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
      yes: true,
      io: capture.io,
      prompt,
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: true } as unknown as NodeJS.WriteStream,
      stderr: { isTTY: true } as unknown as NodeJS.WriteStream,
    })
    expect(code).toBe(0)
    expect(capture.out.join('\n')).toContain('Echo settings updated.')
    expect(planConfirmed).toBe(false)
    const config = readConfig(configPath) as {
      outbound: { alexa: { enabled: boolean } }
    }
    expect(config.outbound.alexa.enabled).toBe(true)
  })

  it('still fails closed for --dry-run without a TTY', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
    })
    const capture = captureIo()
    const code = await runEchoSetup({
      configPath,
      dryRun: true,
      io: capture.io,
      stdin: { isTTY: false } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: false } as unknown as NodeJS.WriteStream,
      stderr: { isTTY: false } as unknown as NodeJS.WriteStream,
    })
    expect(code).toBe(1)
    expect(capture.err.join('\n')).toContain('ECHO_SETUP_FLAGS_REQUIRED')
  })

  it('treats Ctrl+C at the alexacli auth prompt as a clean cancellation', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
    })
    const before = readFileSync(configPath, 'utf8')
    process.env.AATA_ALEXACLI_SCENARIO = 'auth-fail'
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: (options) =>
        options.message.startsWith('alexacli authentication') ? null : true,
    })
    const code = await runEchoSetup({
      configPath,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'cancelled',
      changed: false,
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(prompt.logs.filter((line) => line.startsWith('warn:'))).toEqual([])
  })

  it('warns only once when the user declines alexacli auth', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
    })
    process.env.AATA_ALEXACLI_SCENARIO = 'auth-fail'
    const capture = captureIo()
    const prompt = scriptedPrompt({
      confirm: (options) =>
        options.message.startsWith('alexacli authentication') ? false : true,
    })
    const code = await runEchoSetup({
      configPath,
      io: capture.io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(1)
    const errorOutput = capture.err.join('\n')
    const warning = 'Echo onboarding skipped: alexacli is not authenticated.'
    expect(errorOutput.split(warning).length - 1).toBe(1)
    expect(prompt.logs.filter((line) => line.startsWith('warn:'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'treats Ctrl+C at the Homebrew install prompt as a clean cancellation',
    async () => {
      const dir = tempDir()
      const configPath = writeCliConfig(dir, {
        outboundAlexa: outbound({
          enabled: false,
          binary: join(dir, 'missing-alexacli'),
        }),
      })
      const before = readFileSync(configPath, 'utf8')
      const binDir = tempDir()
      const brewPath = join(binDir, 'brew')
      writeFileSync(brewPath, '#!/bin/sh\nexit 0\n')
      chmodSync(brewPath, 0o755)
      const originalPath = process.env.PATH
      process.env.PATH = `${binDir}:${originalPath ?? ''}`
      try {
        const capture = captureIo()
        const prompt = scriptedPrompt({
          confirm: (options) =>
            options.message.startsWith('alexacli is not installed')
              ? null
              : true,
        })
        const code = await runEchoSetup({
          configPath,
          json: true,
          io: capture.io,
          prompt,
          interactive: true,
        })
        expect(code).toBe(0)
        expect(parseJson(capture.out)).toMatchObject({
          status: 'cancelled',
          changed: false,
        })
        expect(readFileSync(configPath, 'utf8')).toBe(before)
      } finally {
        process.env.PATH = originalPath
      }
    },
  )

  it('requires an interactive terminal and an existing config', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false }),
    })
    const nonInteractive = captureIo()
    const code = await runEchoSetup({
      configPath,
      json: true,
      io: nonInteractive.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(nonInteractive.out)).toMatchObject({
      error: { code: 'ECHO_SETUP_FLAGS_REQUIRED' },
    })

    const missing = captureIo()
    expect(
      await runEchoSetup({
        configPath: join(dir, 'missing.json'),
        json: true,
        io: missing.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missing.out)).toMatchObject({
      error: { code: 'CONFIG_OR_SETUP_REQUIRED' },
    })
  })
})

describe('aata echo bind', () => {
  it('binds the last observed Ask device id to the selected Echo', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const store = new SqliteStore(join(dir, 'bridge.db'), {
      recoverInterrupted: false,
    })
    store.upsertUserContext('amzn1.ask.account.test', {
      lastDeviceId: 'amzn1.ask.device.office',
    })
    store.close()

    const capture = captureIo()
    const code = await runEchoBind({
      configPath,
      device: 'Kitchen',
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    expect(payload.nextSteps).toContain(
      `Restart 'aata --config ${configPath} start' for the device binding to take effect.`,
    )
    const config = readConfig(configPath) as {
      outbound: { alexa: { deviceMap: Record<string, string> } }
    }
    expect(config.outbound.alexa.deviceMap['amzn1.ask.device.office']).toBe(
      'Kitchen',
    )
    expect(config.outbound.alexa.deviceMap['amzn1.ask.device.kitchen']).toBe(
      'Kitchen',
    )
  })

  it('accepts an explicit Ask device id and prompts for the Echo', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const capture = captureIo()
    const prompt = scriptedPrompt({
      select: stubSelect('Kitchen'),
    })
    expect(
      await runEchoBind({
        configPath,
        askDeviceId: 'amzn1.ask.device.explicit',
        json: true,
        io: capture.io,
        prompt,
        interactive: true,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      outbound: { alexa: { deviceMap: Record<string, string> } }
    }
    expect(config.outbound.alexa.deviceMap['amzn1.ask.device.explicit']).toBe(
      'Kitchen',
    )
  })

  it('fails when there is no observed device or the Echo is unknown', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const noDevice = captureIo()
    expect(
      await runEchoBind({
        configPath,
        device: 'Kitchen',
        json: true,
        io: noDevice.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(
      (parseJson(noDevice.out) as { error: { code: string } }).error.code,
    ).toBe('ECHO_NO_OBSERVED_DEVICE')

    const unknown = captureIo()
    expect(
      await runEchoBind({
        configPath,
        askDeviceId: 'amzn1.ask.device.unknown',
        device: 'Garage',
        json: true,
        io: unknown.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(
      (parseJson(unknown.out) as { error: { code: string } }).error.code,
    ).toBe('ECHO_DEVICE_NOT_FOUND')
  })
})

describe('aata echo --dry-run', () => {
  it('plans speak, command and ask without invoking the provider', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const before = readFileSync(configPath, 'utf8')

    const speak = recordingProvider()
    const speakCapture = captureIo()
    expect(
      await runEchoSpeak({
        configPath,
        text: 'Dinner is ready',
        dryRun: true,
        json: true,
        io: speakCapture.io,
        interactive: false,
        provider: speak.provider,
      }),
    ).toBe(0)
    expect(parseJson(speakCapture.out)).toMatchObject({
      status: 'planned',
      changed: false,
      actions: ['Speak text on Office'],
      data: {
        planned: true,
        text: 'Dinner is ready',
        announce: false,
        device: 'Office',
      },
    })
    expect(speak.calls).toEqual({
      listDevices: 0,
      speak: 0,
      command: 0,
      ask: 0,
    })

    const announce = recordingProvider()
    const announceCapture = captureIo()
    expect(
      await runEchoSpeak({
        configPath,
        text: 'Hello everyone',
        announce: true,
        dryRun: true,
        json: true,
        io: announceCapture.io,
        interactive: false,
        provider: announce.provider,
      }),
    ).toBe(0)
    expect(parseJson(announceCapture.out)).toMatchObject({
      status: 'planned',
      changed: false,
      actions: ['Announce text on all Echo devices'],
      data: {
        planned: true,
        text: 'Hello everyone',
        announce: true,
        device: null,
      },
    })
    expect(announce.calls.speak).toBe(0)

    const command = recordingProvider()
    const commandCapture = captureIo()
    expect(
      await runEchoCommand({
        configPath,
        text: 'turn off the lights',
        device: 'Kitchen',
        dryRun: true,
        json: true,
        io: commandCapture.io,
        interactive: false,
        provider: command.provider,
      }),
    ).toBe(0)
    expect(parseJson(commandCapture.out)).toMatchObject({
      status: 'planned',
      changed: false,
      data: {
        planned: true,
        text: 'turn off the lights',
        device: 'Kitchen',
      },
    })
    expect(command.calls).toEqual({
      listDevices: 0,
      speak: 0,
      command: 0,
      ask: 0,
    })

    const ask = recordingProvider()
    const askCapture = captureIo()
    expect(
      await runEchoAsk({
        configPath,
        text: 'what time is it',
        device: 'Kitchen',
        dryRun: true,
        json: true,
        io: askCapture.io,
        interactive: false,
        provider: ask.provider,
      }),
    ).toBe(0)
    expect(parseJson(askCapture.out)).toMatchObject({
      status: 'planned',
      changed: false,
      data: {
        planned: true,
        text: 'what time is it',
        device: 'Kitchen',
      },
    })
    expect(ask.calls).toEqual({
      listDevices: 0,
      speak: 0,
      command: 0,
      ask: 0,
    })

    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('plans echo bind without listing devices or writing config', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const before = readFileSync(configPath, 'utf8')
    const { provider, calls } = recordingProvider()
    const capture = captureIo()
    expect(
      await runEchoBind({
        configPath,
        askDeviceId: 'amzn1.ask.device.explicit',
        device: 'Kitchen',
        dryRun: true,
        json: true,
        io: capture.io,
        interactive: false,
        provider,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(payload.status).toBe('planned')
    expect(payload.changed).toBe(false)
    expect(payload.actions.length).toBeGreaterThan(0)
    expect(calls).toEqual({
      listDevices: 0,
      speak: 0,
      command: 0,
      ask: 0,
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    const config = readConfig(configPath) as {
      outbound: { alexa: { deviceMap: Record<string, string> } }
    }
    expect(
      config.outbound.alexa.deviceMap['amzn1.ask.device.explicit'],
    ).toBeUndefined()
  })

  it('reads the observed device from SQLite during echo bind --dry-run', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const store = new SqliteStore(join(dir, 'bridge.db'), {
      recoverInterrupted: false,
    })
    store.upsertUserContext('amzn1.ask.account.test', {
      lastDeviceId: 'amzn1.ask.device.office',
    })
    store.close()
    const before = readFileSync(configPath, 'utf8')
    const { provider, calls } = recordingProvider()
    const capture = captureIo()
    expect(
      await runEchoBind({
        configPath,
        device: 'Kitchen',
        dryRun: true,
        json: true,
        io: capture.io,
        interactive: false,
        provider,
      }),
    ).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'planned',
      changed: false,
    })
    expect(calls.listDevices).toBe(0)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('requires --device for echo bind --dry-run without listing devices', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const { provider, calls } = recordingProvider()
    const capture = captureIo()
    expect(
      await runEchoBind({
        configPath,
        askDeviceId: 'amzn1.ask.device.explicit',
        dryRun: true,
        json: true,
        io: capture.io,
        interactive: false,
        provider,
      }),
    ).toBe(1)
    expect(
      (parseJson(capture.out) as { error: { code: string } }).error.code,
    ).toBe('ECHO_DEVICE_REQUIRED')
    expect(calls.listDevices).toBe(0)
  })
})
