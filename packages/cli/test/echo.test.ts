import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SqliteStore } from '@any-agent-alexa/core'
import {
  runEchoAsk,
  runEchoBind,
  runEchoCommand,
  runEchoDevices,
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
