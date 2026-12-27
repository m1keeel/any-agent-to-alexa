import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diagnose, runDoctor } from '../src/commands/doctor.js'
import { captureIo, tempDir } from './helpers.js'

const DOWNSTREAM_CHECKS = [
  'security:signature-bypass',
  'security:allowlist',
  'security:local-api-loopback',
  'security:confirm-write',
  'sqlite',
  'outbound:alexa',
  'notifications',
  'drivers',
] as const

describe('aata doctor skipped checks', () => {
  it('marks downstream checks as skip when config is missing', async () => {
    const dir = tempDir()
    const missingPath = join(dir, 'missing.json')
    const report = await diagnose({ configPath: missingPath })
    expect(report.ok).toBe(false)
    expect(
      report.checks.find((check) => check.name === 'config'),
    ).toMatchObject({ status: 'fail' })
    for (const name of DOWNSTREAM_CHECKS) {
      const check = report.checks.find((entry) => entry.name === name)
      expect(check, name).toMatchObject({
        status: 'skip',
        detail: 'Skipped: config is missing or invalid',
      })
    }
    const failing = report.checks.filter((check) => check.status === 'fail')
    expect(failing.map((check) => check.name)).toContain('config')
    expect(
      failing.every((check) => ['config', 'node-runtime'].includes(check.name)),
    ).toBe(true)

    const capture = captureIo()
    expect(
      await runDoctor({
        configPath: missingPath,
        json: true,
        io: capture.io,
      }),
    ).toBe(1)
    const payload = JSON.parse(capture.out.join('\n')) as {
      status: string
      error: { code: string; message: string }
      data: { ok: boolean; checks: Array<{ name: string; status: string }> }
    }
    expect(payload.status).toBe('error')
    expect(payload.error.code).toBe('DOCTOR_FAILED')
    expect(payload.data.ok).toBe(false)
    expect(payload.error.message).toBe(
      `Doctor found ${String(failing.length)} failing check(s): ${failing
        .map((check) => check.name)
        .join(', ')}.`,
    )
    for (const name of DOWNSTREAM_CHECKS) {
      expect(
        payload.data.checks.find((check) => check.name === name)?.status,
      ).toBe('skip')
    }

    const human = captureIo()
    expect(await runDoctor({ configPath: missingPath, io: human.io })).toBe(1)
    const lines = human.out.join('\n')
    expect(lines).toContain(
      '[SKIP] security:allowlist: Skipped: config is missing or invalid',
    )
    expect(lines).toContain(
      '[SKIP] drivers: Skipped: config is missing or invalid',
    )
    expect(lines).toContain('Doctor: FAILED')
  })
})
