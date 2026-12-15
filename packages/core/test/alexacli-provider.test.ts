import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AlexacliOutboundProvider,
  AlexacliProviderError,
} from '../src/outbound/alexacli-provider.js'

const fixture = fileURLToPath(
  new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
)
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setup(
  scenario = 'ok',
  timeoutMs = 2000,
): {
  provider: AlexacliOutboundProvider
  logPath: string
  args: () => string[][]
} {
  const dir = mkdtempSync(join(tmpdir(), 'aata-alexacli-'))
  dirs.push(dir)
  const logPath = join(dir, 'calls.log')
  const provider = new AlexacliOutboundProvider({
    binary: fixture,
    timeoutMs,
    env: {
      ...process.env,
      AATA_ALEXACLI_SCENARIO: scenario,
      AATA_ALEXACLI_LOG: logPath,
    },
  })
  return {
    provider,
    logPath,
    args: () => {
      try {
        return readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      } catch {
        return []
      }
    },
  }
}

describe('AlexacliOutboundProvider', () => {
  it('reports a valid authenticated session', async () => {
    const { provider } = setup()
    expect(await provider.healthcheck()).toEqual({
      ok: true,
      detail: 'alexacli authentication is valid',
    })
  })

  it('maps expired credentials to an actionable message', async () => {
    const { provider } = setup('auth-fail')
    const result = await provider.healthcheck()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('alexacli authentication expired')
    expect(result.detail).toContain('alexacli auth')
  })

  it('reports exit-0 unconfigured responses as unhealthy', async () => {
    const { provider } = setup('auth-not-configured')
    const result = await provider.healthcheck()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('Not configured')
    expect(result.detail).toContain('alexacli auth')
  })

  it('reports explicit false auth flags as unhealthy', async () => {
    const { provider } = setup('auth-false')
    const result = await provider.healthcheck()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('alexacli auth')
  })

  it('inspects bare JSON string healthcheck responses on exit 0', async () => {
    const { provider } = setup('auth-json-string')
    const result = await provider.healthcheck()
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('Not authenticated')
  })

  it('scrubs quoted secrets and Amazon tokens from healthcheck details', async () => {
    const { provider } = setup('auth-secret-detail')
    const result = await provider.healthcheck()
    expect(result.ok).toBe(false)
    expect(result.detail).not.toContain('quoted-secret')
    expect(result.detail).not.toContain('token-secret')
    expect(result.detail).not.toContain('Atnr|')
    expect(result.detail).toContain('[redacted]')
    expect(result.detail).toContain('[redacted-lwa-token]')
  })

  it('retries auth status without --json when the flag is unsupported', async () => {
    const { provider, args } = setup('auth-json-unsupported')
    expect((await provider.healthcheck()).ok).toBe(true)
    expect(args()).toEqual([
      ['auth', 'status', '--verify', '--json'],
      ['auth', 'status', '--verify'],
    ])
  })

  it('fails closed when the binary is missing', async () => {
    const provider = new AlexacliOutboundProvider({
      binary: '/nonexistent/aata-alexacli',
      timeoutMs: 500,
    })
    const health = await provider.healthcheck()
    expect(health.ok).toBe(false)
    expect(health.detail).toContain('binary not found')

    await expect(provider.listDevices()).rejects.toMatchObject({
      code: 'ALEXACLI_NOT_FOUND',
    })
  })

  it('parses devices --json', async () => {
    const { provider, args } = setup()
    const devices = await provider.listDevices()
    expect(args()).toEqual([['devices', '--json']])
    expect(devices).toEqual([
      {
        name: 'Office',
        serialNumber: 'SN-1',
        deviceType: 'ECHO_DOT',
        online: true,
      },
      { name: 'Kitchen', serialNumber: 'SN-2', deviceType: 'ECHO_SHOW' },
    ])
  })

  it('parses alexacli 0.6.0 device envelopes', async () => {
    const envelope = setup('devices-envelope')
    expect(await envelope.provider.listDevices()).toHaveLength(2)

    const dataObject = setup('devices-data-object')
    const devices = await dataObject.provider.listDevices()
    expect(devices.map((device) => device.name)).toEqual(['Office', 'Kitchen'])
  })

  it('passes spoken text and device names as literal argument values', async () => {
    const { provider, args } = setup()
    const text = '$(rm -rf /) && echo "hi"'
    await provider.speak({ text, device: 'Living Room' })
    await provider.speak({ text: 'Dinner time', announce: true })
    await provider.command({ text: 'turn off the lights', device: 'Office' })
    await provider.command({ text: 'set a timer' })

    expect(args()).toEqual([
      ['speak', text, '-d', 'Living Room'],
      ['speak', 'Dinner time', '--announce'],
      ['command', 'turn off the lights', '-d', 'Office'],
      ['command', 'set a timer'],
    ])
  })

  it('requires a target device unless announce mode is used', async () => {
    const { provider } = setup()
    await expect(provider.speak({ text: 'Hello' })).rejects.toMatchObject({
      code: 'ALEXACLI_INVALID_ARGUMENT',
    })
    await expect(provider.speak({ text: '   ' })).rejects.toMatchObject({
      code: 'ALEXACLI_INVALID_ARGUMENT',
    })
  })

  it('asks with --json and returns the response text', async () => {
    const { provider, args } = setup()
    const result = await provider.ask({
      text: 'what time is it',
      device: 'Kitchen',
    })
    expect(args()).toEqual([
      ['ask', 'what time is it', '-d', 'Kitchen', '--json'],
    ])
    expect(result.responseText).toBe('It is noon.')
    expect(result.raw).toEqual({ response: { text: 'It is noon.' } })
  })

  it('parses alexacli 0.6.0 ask envelopes', async () => {
    const objectResponse = setup('ask-data-response')
    const fromObject = await objectResponse.provider.ask({
      text: 'what time is it',
      device: 'Kitchen',
    })
    expect(fromObject.responseText).toBe('It is noon.')
    expect(fromObject.raw).toEqual({
      data: { response: 'It is noon.' },
      success: true,
    })

    const stringResponse = setup('ask-data-string')
    const fromString = await stringResponse.provider.ask({
      text: 'what time is it',
      device: 'Kitchen',
    })
    expect(fromString.responseText).toBe('It is noon.')
  })

  it('maps a missing device without leaking provider output', async () => {
    const { provider } = setup('device-not-found')
    await expect(
      provider.speak({ text: 'Hello', device: 'Office' }),
    ).rejects.toMatchObject({
      code: 'ALEXACLI_DEVICE_NOT_FOUND',
      message: 'Error: device Office not found',
    })
  })

  it('scrubs credentials from provider errors', async () => {
    const { provider } = setup('provider-fail')
    let caught: unknown
    try {
      await provider.speak({ text: 'Hello', device: 'Office' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AlexacliProviderError)
    const message = (caught as Error).message
    expect(message).not.toContain('super-secret')
    expect(message).not.toContain('abcdef')
    expect(message).toContain('[redacted]')
  })

  it('scrubs JSON-quoted secrets from provider errors', async () => {
    const { provider } = setup('provider-fail-json')
    let caught: unknown
    try {
      await provider.speak({ text: 'Hello', device: 'Office' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AlexacliProviderError)
    const message = (caught as Error).message
    expect(message).not.toContain('Atza|')
    expect(message).not.toContain('quoted-secret')
    expect(message).not.toContain('abc.def')
    expect(message).toContain('[redacted]')
  })

  it('kills a hung invocation after timeoutMs', async () => {
    const { provider } = setup('hang', 100)
    await expect(
      provider.speak({ text: 'Hello', device: 'Office' }),
    ).rejects.toMatchObject({ code: 'ALEXACLI_TIMEOUT' })
  })
})
