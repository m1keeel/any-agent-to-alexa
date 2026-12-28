import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveConfigPath } from '@any-agent-alexa/core'
import {
  runSecurityMode,
  runSecurityPin,
  runSecurityUsersAdd,
  runSecurityUsersList,
  runSecurityUsersRemove,
} from '../src/commands/security.js'
import { restartNextSteps } from '../src/commands/common.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import { loadSetupState } from '../src/config/setup-state.js'
import { captureIo, readConfig, tempDir, writeCliConfig } from './helpers.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

async function withDefaultConfigEnv<T>(
  configPath: string,
  action: () => Promise<T>,
): Promise<T> {
  const previous = process.env['ANY_AGENT_ALEXA_CONFIG']
  process.env['ANY_AGENT_ALEXA_CONFIG'] = configPath
  try {
    return await action()
  } finally {
    if (previous === undefined) {
      delete process.env['ANY_AGENT_ALEXA_CONFIG']
    } else {
      process.env['ANY_AGENT_ALEXA_CONFIG'] = previous
    }
  }
}

describe('aata security users', () => {
  it('lists, adds, and removes users in setup mode', async () => {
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

    const emptyList = captureIo()
    expect(
      await runSecurityUsersList({
        configPath,
        json: true,
        io: emptyList.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(emptyList.out)).toMatchObject({
      status: 'ready',
      data: { mode: 'setup', allowedUserIds: [] },
    })

    const addCapture = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.first', {
        configPath,
        yes: true,
        json: true,
        io: addCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(addCapture.out)).toMatchObject({
      status: 'updated',
      changed: true,
      data: {
        mode: 'setup',
        allowedUserIds: ['amzn1.ask.account.first'],
      },
    })
    expect(loadSetupState(join(dir, 'setup.json'))?.allowedUserIds).toEqual([
      'amzn1.ask.account.first',
    ])
    expect(parseJson(addCapture.out).nextSteps).toEqual(
      expect.arrayContaining([expect.stringContaining('setup.json')]),
    )

    const idempotent = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.first', {
        configPath,
        yes: true,
        json: true,
        io: idempotent.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(idempotent.out)).toMatchObject({
      status: 'ready',
      changed: false,
      data: { allowedUserIds: ['amzn1.ask.account.first'] },
    })

    const listCapture = captureIo()
    expect(
      await runSecurityUsersList({
        configPath,
        json: true,
        io: listCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(listCapture.out)).toMatchObject({
      data: {
        mode: 'setup',
        allowedUserIds: ['amzn1.ask.account.first'],
      },
    })

    const removeCapture = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.first', {
        configPath,
        yes: true,
        json: true,
        io: removeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(removeCapture.out)).toMatchObject({
      status: 'updated',
      data: { mode: 'setup', allowedUserIds: [] },
    })
    expect(loadSetupState(join(dir, 'setup.json'))?.allowedUserIds).toEqual([])
  })

  it('manages config.json allowlist and refuses removing the last user', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      allowedUserIds: ['amzn1.ask.account.one'],
    })
    const initial = captureIo()
    expect(
      await runSecurityUsersList({
        configPath,
        json: true,
        io: initial.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(initial.out)).toMatchObject({
      data: {
        mode: 'config',
        allowedUserIds: ['amzn1.ask.account.one'],
      },
    })

    const addCapture = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        yes: true,
        json: true,
        io: addCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(addCapture.out)).toMatchObject({
      status: 'updated',
      changed: true,
      data: {
        mode: 'config',
        allowedUserIds: ['amzn1.ask.account.one', 'amzn1.ask.account.two'],
      },
    })
    expect(parseJson(addCapture.out).nextSteps).toContain(
      `Restart 'aata --config ${configPath} start' for the changes to take effect.`,
    )
    expect(
      (readConfig(configPath) as { alexa: { allowedUserIds: string[] } }).alexa
        .allowedUserIds,
    ).toEqual(['amzn1.ask.account.one', 'amzn1.ask.account.two'])

    const idempotent = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        yes: true,
        json: true,
        io: idempotent.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(idempotent.out)).toMatchObject({
      status: 'ready',
      changed: false,
    })

    const remove = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.one', {
        configPath,
        yes: true,
        json: true,
        io: remove.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(remove.out)).toMatchObject({
      status: 'updated',
      data: { allowedUserIds: ['amzn1.ask.account.two'] },
    })

    const beforeLast = readFileSync(configPath, 'utf8')
    const last = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.two', {
        configPath,
        yes: true,
        json: true,
        io: last.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(last.out)).toMatchObject({
      error: {
        code: 'SECURITY_LAST_USER_REQUIRED',
        message:
          'Cannot remove the last allowed Alexa user from config.json (fail-closed). Add another user first.',
      },
    })
    expect(readFileSync(configPath, 'utf8')).toBe(beforeLast)
  })

  it('emits changed: false for --dry-run plans while keeping needs_confirmation semantics', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      allowedUserIds: ['amzn1.ask.account.one'],
    })
    const before = readFileSync(configPath, 'utf8')

    const dryRun = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        dryRun: true,
        json: true,
        io: dryRun.io,
        interactive: false,
      }),
    ).toBe(0)
    const planned = parseJson(dryRun.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(planned.status).toBe('planned')
    expect(planned.changed).toBe(false)
    expect(planned.actions.length).toBeGreaterThan(0)
    expect(readFileSync(configPath, 'utf8')).toBe(before)

    const needsConfirm = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        json: true,
        io: needsConfirm.io,
        interactive: false,
      }),
    ).toBe(1)
    // needs_confirmation intentionally previews whether applying the plan would
    // change state; the changed: false guarantee is scoped to --dry-run plans.
    expect(parseJson(needsConfirm.out)).toMatchObject({
      status: 'needs_confirmation',
      changed: true,
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('omits --config from restart next steps for the default path', () => {
    expect(restartNextSteps([], '/custom/path/config.json')).toEqual([
      "Restart 'aata --config /custom/path/config.json start' for the changes to take effect.",
    ])
    expect(restartNextSteps([], resolveConfigPath())).toEqual([
      "Restart 'aata start' for the changes to take effect.",
    ])
    expect(restartNextSteps(['Extra step.'], resolveConfigPath())).toEqual([
      'Extra step.',
      "Restart 'aata start' for the changes to take effect.",
    ])
  })

  it('propagates custom --config restart hints for mode, pin and removal', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      allowedUserIds: ['amzn1.ask.account.one', 'amzn1.ask.account.two'],
    })
    const expected = `Restart 'aata --config ${configPath} start' for the changes to take effect.`

    const modeCapture = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'claude',
        mode: 'auto',
        yes: true,
        json: true,
        io: modeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(modeCapture.out).nextSteps).toContain(expected)

    const pinCapture = captureIo()
    expect(
      await runSecurityPin({
        configPath,
        pin: '1234',
        yes: true,
        json: true,
        io: pinCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(pinCapture.out).nextSteps).toContain(expected)

    const removeCapture = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.one', {
        configPath,
        yes: true,
        json: true,
        io: removeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(removeCapture.out).nextSteps).toContain(expected)
  })

  it('omits --config from mode, pin and removal restart hints for the default path', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      allowedUserIds: ['amzn1.ask.account.one', 'amzn1.ask.account.two'],
    })
    await withDefaultConfigEnv(configPath, async () => {
      const expected = "Restart 'aata start' for the changes to take effect."

      const modeCapture = captureIo()
      expect(
        await runSecurityMode({
          configPath,
          agent: 'claude',
          mode: 'auto',
          yes: true,
          json: true,
          io: modeCapture.io,
          interactive: false,
        }),
      ).toBe(0)
      const modeSteps = parseJson(modeCapture.out).nextSteps as string[]
      expect(modeSteps).toContain(expected)
      expect(modeSteps.join('\n')).not.toContain('--config')

      const pinCapture = captureIo()
      expect(
        await runSecurityPin({
          configPath,
          pin: '1234',
          yes: true,
          json: true,
          io: pinCapture.io,
          interactive: false,
        }),
      ).toBe(0)
      const pinSteps = parseJson(pinCapture.out).nextSteps as string[]
      expect(pinSteps).toContain(expected)
      expect(pinSteps.join('\n')).not.toContain('--config')

      const removeCapture = captureIo()
      expect(
        await runSecurityUsersRemove('amzn1.ask.account.one', {
          configPath,
          yes: true,
          json: true,
          io: removeCapture.io,
          interactive: false,
        }),
      ).toBe(0)
      const removeSteps = parseJson(removeCapture.out).nextSteps as string[]
      expect(removeSteps).toContain(expected)
      expect(removeSteps.join('\n')).not.toContain('--config')
    })
  })

  it('strips custom --config restart hints from setup-mode next steps', async () => {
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
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.first', {
        configPath,
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      nextSteps: string[]
    }
    expect(payload.status).toBe('updated')
    expect(payload.nextSteps).toContain(
      'Updated the resumable setup draft (setup.json).',
    )
    expect(payload.nextSteps.join('\n')).not.toContain('Restart')
    expect(loadSetupState(join(dir, 'setup.json'))?.allowedUserIds).toEqual([
      'amzn1.ask.account.first',
    ])
  })

  it('validates IDs and requires confirmation in non-interactive mode', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      allowedUserIds: ['amzn1.ask.account.one'],
    })
    const empty = captureIo()
    expect(
      await runSecurityUsersAdd('   ', {
        configPath,
        yes: true,
        json: true,
        io: empty.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(empty.out)).toMatchObject({
      error: { code: 'SECURITY_USER_ID_INVALID' },
    })

    const missing = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.missing', {
        configPath,
        yes: true,
        json: true,
        io: missing.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missing.out)).toMatchObject({
      error: { code: 'SECURITY_USER_NOT_FOUND' },
    })

    const before = readFileSync(configPath, 'utf8')
    const needsConfirm = captureIo()
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        json: true,
        io: needsConfirm.io,
        interactive: false,
      }),
    ).toBe(1)
    // Established contract: needs_confirmation keeps changed: true when a write
    // would be required; only --dry-run plans guarantee changed: false.
    expect(parseJson(needsConfirm.out)).toMatchObject({
      status: 'needs_confirmation',
      changed: true,
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)

    expect(
      await runSecurityUsersAdd('amzn1.ask.account.two', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const beforeRemove = readFileSync(configPath, 'utf8')
    const removeNeedsConfirm = captureIo()
    expect(
      await runSecurityUsersRemove('amzn1.ask.account.one', {
        configPath,
        json: true,
        io: removeNeedsConfirm.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(removeNeedsConfirm.out)).toMatchObject({
      status: 'needs_confirmation',
    })
    expect(readFileSync(configPath, 'utf8')).toBe(beforeRemove)
  })
})
