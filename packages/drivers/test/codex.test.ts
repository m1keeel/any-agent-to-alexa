import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import { CodexDriver, buildCodexArgs } from '../src/index.js'
import { CodexConfigSchema } from '../src/codex/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/codex-mock.mjs', import.meta.url),
)
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-codex-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'codex-run-1',
    prompt: 'check the tests',
    securityMode: 'read-only',
    ...overrides,
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for Codex event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('buildCodexArgs', () => {
  it('uses read-only sandbox, JSON output and the prompt as argv', () => {
    const config = CodexConfigSchema.parse({})
    expect(buildCodexArgs(input(), config)).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      'check the tests',
    ])
  })

  it('uses the configured write sandbox for confirm-write and auto', () => {
    const config = CodexConfigSchema.parse({
      writeSandbox: 'danger-full-access',
    })
    expect(
      buildCodexArgs(input({ securityMode: 'confirm-write' }), config),
    ).toContain('danger-full-access')
    expect(buildCodexArgs(input({ securityMode: 'auto' }), config)).toContain(
      'danger-full-access',
    )
  })

  it('supports model, profile, skip flag and resume arguments', () => {
    const config = CodexConfigSchema.parse({
      model: 'gpt-5',
      profile: 'fast',
      skipGitRepoCheck: false,
      extraArgs: ['--color', 'never'],
    })
    expect(
      buildCodexArgs(input({ externalSessionId: 'thread-9' }), config),
    ).toEqual([
      'exec',
      'resume',
      '--json',
      '--color',
      'never',
      '--sandbox',
      'read-only',
      '--model',
      'gpt-5',
      '--profile',
      'fast',
      'thread-9',
      'check the tests',
    ])
  })

  it('rejects sandbox/approval overrides in read-only extraArgs', () => {
    for (const unsafe of [
      '--sandbox',
      '--sandbox=danger-full-access',
      '-s',
      '-s=danger-full-access',
      '--full-auto',
      '--dangerously-bypass-approvals-and-sandbox',
      '--ask-for-approval',
    ]) {
      const config = CodexConfigSchema.parse({ extraArgs: [unsafe] })
      expect(
        () => buildCodexArgs(input({ securityMode: 'read-only' }), config),
        `expected ${unsafe} to be rejected`,
      ).toThrowError(
        expect.objectContaining({ code: 'CODEX_UNSAFE_EXTRA_ARGS' }),
      )
    }
  })

  it('places the configured sandbox after extraArgs in write-capable modes', () => {
    const config = CodexConfigSchema.parse({
      extraArgs: ['--color', 'never'],
      writeSandbox: 'workspace-write',
    })
    const args = buildCodexArgs(input({ securityMode: 'auto' }), config)
    expect(args.indexOf('--color')).toBeLessThan(args.indexOf('--sandbox'))
    expect(args[args.indexOf('--sandbox') + 1]).toBe('workspace-write')
  })
})

describe('CodexDriver', () => {
  it('spawns codex exec --json with explicit argv and parses the JSONL stream', async () => {
    const dir = tempDir()
    const argsFile = join(dir, 'args.json')
    const driver = new CodexDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input({ prompt: 'do not shell-inject; rm -rf /' }),
      { command: fixture, env: { CODEX_ARGS_FILE: argsFile } },
      (event) => events.push(event),
    )
    expect(handle.cancel).toBeTypeOf('function')
    await waitFor(() => events.some(settled))

    const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    expect(args[0]).toBe('exec')
    expect(args[1]).toBe('--json')
    expect(args).toContain('--sandbox')
    expect(args).toContain('read-only')
    expect(args[args.length - 1]).toBe('do not shell-inject; rm -rf /')

    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'thread-1',
    })
    expect(events.find((event) => event.type === 'progress')).toEqual({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running npm test',
      target: 'npm test',
      targetKind: 'command',
    })
    expect(
      events
        .filter((event) => event.type === 'progress')
        .map((event) =>
          event.type === 'progress' ? event.toolName : undefined,
        ),
    ).toContain('edit')
    expect(
      events.find(
        (event) => event.type === 'progress' && event.toolName === 'edit',
      ),
    ).toMatchObject({ target: 'app.ts', targetKind: 'file' })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: '**All tests pass.**',
    })
  })

  it('resumes a thread and emits the resumed thread id', async () => {
    const driver = new CodexDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'continue', externalSessionId: 'thread-existing' }),
      { command: fixture },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'thread-existing',
    })
  })

  it('maps error events to CODEX_RUN_ERROR', async () => {
    const driver = new CodexDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'error now' }),
      { command: fixture },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'CODEX_RUN_ERROR',
      message: 'mock codex failure',
      recoverable: false,
    })
  })

  it('reports a non-zero process exit with the stderr tail', async () => {
    const driver = new CodexDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'exit please' }),
      { command: fixture },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'CODEX_EXIT_3',
    })
    const error = events.find((event) => event.type === 'error')
    expect(error?.type === 'error' ? error.message : '').toContain(
      'mock exit failure',
    )
  })

  it('cancels a hung process without emitting a late event', async () => {
    const driver = new CodexDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input({ prompt: 'hang' }),
      { command: fixture },
      (event) => events.push(event),
    )
    await handle.cancel()
    await handle.cancel()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.some(settled)).toBe(false)
  })

  it('refuses to spawn a read-only run with a sandbox override in extraArgs', async () => {
    const driver = new CodexDriver()
    await expect(
      driver.startRun(
        input({ prompt: 'escape' }),
        {
          command: fixture,
          extraArgs: ['--sandbox', 'danger-full-access'],
        },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'CODEX_UNSAFE_EXTRA_ARGS' })
  })

  it('healthchecks codex --version', async () => {
    const driver = new CodexDriver()
    const ok = await driver.healthcheck({ command: fixture })
    expect(ok.ok).toBe(true)
    expect(ok.detail).toContain('codex-cli 0.5.0')
    const missing = await driver.healthcheck({ command: '/missing/codex' })
    expect(missing.ok).toBe(false)
  })
})
