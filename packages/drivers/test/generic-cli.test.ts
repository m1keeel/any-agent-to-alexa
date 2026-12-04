import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import { GenericCliDriver } from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/generic-cli-mock.mjs', import.meta.url),
)

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'generic-run-1',
    prompt: 'hello',
    securityMode: 'read-only',
    ...overrides,
  }
}

async function collect(
  driver: GenericCliDriver,
  config: Record<string, unknown>,
  runInput: RunInput,
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = []
  const handle = await driver.startRun(runInput, config, (event) =>
    events.push(event),
  )
  return { events, cancel: () => handle.cancel() }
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
  throw new Error('Timed out waiting for generic-cli event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('GenericCliDriver', () => {
  it('passes the prompt literally into an explicit argv element', async () => {
    const driver = new GenericCliDriver()
    const malicious = '$(whoami); rm -rf /tmp/aaa-should-not-exist `id`'
    const { events } = await collect(
      driver,
      { command: fixture, argsTemplate: ['echo', '{{prompt}}'] },
      input({ prompt: malicious }),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: malicious,
    })
  })

  it('substitutes per array element including session id and cwd', async () => {
    const driver = new GenericCliDriver()
    const { events } = await collect(
      driver,
      {
        command: fixture,
        argsTemplate: ['args', '{{cwd}}', '{{securityMode}}', '{{prompt}}'],
        resumeArgsTemplate: [
          'args',
          '--session',
          '{{sessionId}}',
          '{{prompt}}',
        ],
      },
      input({
        prompt: 'resume me',
        externalSessionId: 'external-123',
        cwd: process.cwd(),
      }),
    )
    await waitFor(() => events.some(settled))
    const completed = events.find((event) => event.type === 'completed')
    expect(completed?.type).toBe('completed')
    const args = JSON.parse(
      (completed as { rawText: string }).rawText,
    ) as string[]
    expect(args).toEqual(['--session', 'external-123', 'resume me'])
  })

  it('does not re-expand placeholders contained in the prompt', async () => {
    const driver = new GenericCliDriver()
    const prompt = 'literal {{cwd}} and {{sessionId}} and {{securityMode}}'
    const { events } = await collect(
      driver,
      { command: fixture, argsTemplate: ['echo', '{{prompt}}'] },
      input({
        prompt,
        cwd: process.cwd(),
        externalSessionId: 'session-should-not-leak',
        securityMode: 'read-only',
      }),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: prompt,
    })
  })

  it('extracts JSON result and session id paths', async () => {
    const driver = new GenericCliDriver()
    const { events } = await collect(
      driver,
      {
        command: fixture,
        argsTemplate: ['json', '{{prompt}}'],
        outputMode: 'json',
        jsonResultPath: 'response.text',
        jsonSessionIdPath: 'session.id',
      },
      input(),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'json-session',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'JSON answer',
    })
  })

  it('parses the last non-empty JSON line', async () => {
    const driver = new GenericCliDriver()
    const { events } = await collect(
      driver,
      {
        command: fixture,
        argsTemplate: ['json-lines', '{{prompt}}'],
        outputMode: 'json',
        jsonResultPath: 'response',
        jsonSessionIdPath: 'session.id',
      },
      input(),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'line answer',
    })
  })

  it('reports invalid JSON output', async () => {
    const driver = new GenericCliDriver()
    const { events } = await collect(
      driver,
      {
        command: fixture,
        argsTemplate: ['invalid-json', '{{prompt}}'],
        outputMode: 'json',
      },
      input(),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'GENERIC_CLI_INVALID_JSON',
    })
  })

  it('reports non-zero exits with stderr', async () => {
    const driver = new GenericCliDriver()
    const { events } = await collect(
      driver,
      { command: fixture, argsTemplate: ['fail', '{{prompt}}'] },
      input(),
    )
    await waitFor(() => events.some(settled))
    const error = events.find((event) => event.type === 'error')
    expect(error).toMatchObject({ code: 'GENERIC_CLI_EXIT_2' })
    expect((error as { message: string }).message).toContain('generic failure')
  })

  it('cancels a hanging process', async () => {
    const driver = new GenericCliDriver()
    const { events, cancel } = await collect(
      driver,
      { command: fixture, argsTemplate: ['hang', '{{prompt}}'] },
      input(),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    await cancel()
    await cancel()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events).toHaveLength(0)
  })

  it('exposes resume capabilities based on the configured template', () => {
    expect(new GenericCliDriver().capabilities.resumeSession).toBe(false)
    expect(
      new GenericCliDriver({
        config: {
          command: fixture,
          argsTemplate: ['{{prompt}}'],
          resumeArgsTemplate: ['--resume', '{{sessionId}}', '{{prompt}}'],
        },
      }).capabilities.resumeSession,
    ).toBe(true)
  })

  it('rejects invalid templates and workspace paths', async () => {
    const driver = new GenericCliDriver()
    await expect(
      driver.startRun(
        input(),
        { command: fixture, argsTemplate: ['no-prompt'] },
        () => {},
      ),
    ).rejects.toBeInstanceOf(Error)
    await expect(
      driver.startRun(
        input({ cwd: '/definitely/not/a/workspace' }),
        { command: fixture, argsTemplate: ['{{prompt}}'] },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'INVALID_WORKSPACE_PATH' })
  })

  it('healthchecks the configured binary', async () => {
    const driver = new GenericCliDriver()
    expect(
      (
        await driver.healthcheck({
          command: fixture,
          argsTemplate: ['{{prompt}}'],
        })
      ).ok,
    ).toBe(true)
    expect(
      (
        await driver.healthcheck({
          command: '/missing/generic-binary',
          argsTemplate: ['{{prompt}}'],
        })
      ).ok,
    ).toBe(false)
  })
})
