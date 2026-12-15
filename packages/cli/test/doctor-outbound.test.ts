import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { diagnose } from '../src/commands/doctor.js'
import { tempDir, writeCliConfig } from './helpers.js'

const fixture = fileURLToPath(
  new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
)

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
    ...overrides,
  }
}

function checkNamed(
  report: Awaited<ReturnType<typeof diagnose>>,
  name: string,
): { status: string; detail: string } | undefined {
  return report.checks.find((check) => check.name === name)
}

describe('aata doctor outbound checks', () => {
  it('passes a healthy alexacli and matching default device', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'outbound:alexacli')).toMatchObject({
      status: 'pass',
    })
    expect(checkNamed(report, 'outbound:default-device')).toMatchObject({
      status: 'pass',
    })
    expect(report.ok).toBe(true)
  })

  it('fails when alexacli has no valid authentication', async () => {
    process.env.AATA_ALEXACLI_SCENARIO = 'auth-fail'
    try {
      const dir = tempDir()
      const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
      const report = await diagnose({ configPath })
      expect(checkNamed(report, 'outbound:alexacli')).toMatchObject({
        status: 'fail',
      })
      expect(checkNamed(report, 'outbound:default-device')).toMatchObject({
        status: 'warn',
      })
      expect(report.ok).toBe(false)
    } finally {
      delete process.env.AATA_ALEXACLI_SCENARIO
    }
  })

  it('fails when alexacli reports an exit-0 unconfigured response', async () => {
    process.env.AATA_ALEXACLI_SCENARIO = 'auth-not-configured'
    try {
      const dir = tempDir()
      const configPath = writeCliConfig(dir, { outboundAlexa: outbound() })
      const report = await diagnose({ configPath })
      const check = checkNamed(report, 'outbound:alexacli')
      expect(check).toMatchObject({ status: 'fail' })
      expect(check?.detail).toContain('alexacli auth')
      expect(report.ok).toBe(false)
    } finally {
      delete process.env.AATA_ALEXACLI_SCENARIO
    }
  })

  it('fails when defaultDevice is not returned by alexacli', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ defaultDevice: 'Garage' }),
    })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'outbound:default-device')).toMatchObject({
      status: 'fail',
    })
    expect(report.ok).toBe(false)
  })

  it('fails when the configured binary is missing', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ binary: join(dir, 'nope') }),
    })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'outbound:alexacli')).toMatchObject({
      status: 'fail',
    })
  })

  it('warns about enabled notifications without channels', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false, mode: 'announce' }),
      notifications: { enabled: true, channels: [] },
    })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'notifications:channels')).toMatchObject({
      status: 'warn',
    })
    expect(report.ok).toBe(true)
  })

  it('warns about plain HTTP webhooks to non-loopback hosts', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false, mode: 'announce' }),
      notifications: {
        enabled: true,
        channels: [
          {
            id: 'ntfy',
            type: 'webhook',
            enabled: true,
            url: 'http://example.test/hook',
          },
        ],
      },
    })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'notifications:webhook:ntfy')).toMatchObject({
      status: 'warn',
    })
    expect(report.ok).toBe(true)
  })

  it('does not warn for loopback HTTP webhooks', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: outbound({ enabled: false, mode: 'announce' }),
      notifications: {
        enabled: true,
        channels: [
          {
            id: 'local',
            type: 'webhook',
            enabled: true,
            url: 'http://127.0.0.1:8080/hook',
          },
        ],
      },
    })
    const report = await diagnose({ configPath })
    expect(checkNamed(report, 'notifications:webhook:local')).toBeUndefined()
  })
})
