import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type {
  AgentDriver,
  NormalizedEvent,
  RunInput,
} from '@any-agent-alexa/core'
import { AcpDriver, hasAcpCapability } from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/acp-mock.mjs', import.meta.url),
)
const antigravityFixture = fileURLToPath(
  new URL('./fixtures/antigravity-mock.mjs', import.meta.url),
)

function readLoggedRequests(logPath: string): Array<Record<string, unknown>> {
  if (!existsSync(logPath)) {
    return []
  }
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry['event'] === 'request')
}

function input(prompt: string, overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'acp-run-1',
    prompt,
    securityMode: 'read-only',
    ...overrides,
  }
}

async function collect(
  driver: AgentDriver,
  prompt: string,
  overrides: Partial<RunInput> = {},
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = []
  const handle = await driver.startRun(
    input(prompt, overrides),
    { command: fixture, initTimeoutMs: 3000 },
    (event) => events.push(event),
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
  throw new Error('Timed out waiting for ACP event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('AcpDriver', () => {
  it('initializes, creates a session, streams updates and completes', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'hello')
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'session-1',
    })
    expect(events.find((event) => event.type === 'progress')).toMatchObject({
      toolName: 'search',
      summary: 'Searching',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Hello from ACP',
    })
  })

  it('allows read tool permissions in read-only mode', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'please read the file')
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Read decision allow-once',
    })
  })

  it('rejects write permissions in read-only mode and emits needs_approval', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'please write the file')
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: '900',
      summary: 'Edit file',
    })
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision reject-once',
    })
  })

  it.each([
    ['readonly edit', 'Write file'],
    ['readonly shell', 'shell'],
  ])(
    'fails closed on a %s tool call in read-only mode',
    async (prompt, expectedSummary) => {
      const driver = new AcpDriver()
      const { events } = await collect(driver, prompt)
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )

      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-guard',
        summary: expectedSummary,
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
    },
  )

  it('defers an execute stub only when deferReadOnlyExecuteStub is enabled', async () => {
    const driver = new AcpDriver()
    try {
      const events: NormalizedEvent[] = []
      const handle = await driver.startRun(
        input('readonly shell'),
        {
          command: fixture,
          initTimeoutMs: 3000,
          deferReadOnlyExecuteStub: true,
        },
        (event) => events.push(event),
      )
      await waitFor(() => events.some((event) => event.type === 'progress'))
      expect(events.find((event) => event.type === 'progress')).toMatchObject({
        toolName: 'shell',
        summary: 'shell',
      })
      expect(events.some((event) => event.type === 'needs_approval')).toBe(
        false,
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some((event) => event.type === 'needs_approval')).toBe(
        false,
      )
      await handle.cancel()
    } finally {
      await driver.shutdown()
    }
  })

  it.each([
    ['readonly reuse pending', 'call-pending'],
    ['readonly reuse pending read update', 'call-pending-read'],
  ])(
    'fails closed when a tool call reuses a pending execute toolCallId (%s)',
    async (query, approvalId) => {
      const driver = new AcpDriver()
      try {
        const events: NormalizedEvent[] = []
        await driver.startRun(
          input(query),
          {
            command: fixture,
            initTimeoutMs: 3000,
            deferReadOnlyExecuteStub: true,
          },
          (event) => events.push(event),
        )
        await waitFor(() =>
          events.some((event) => event.type === 'needs_approval'),
        )
        expect(events.find((event) => event.type === 'needs_approval')).toEqual(
          {
            type: 'needs_approval',
            approvalId,
            summary: 'shell',
          },
        )
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(events.some(settled)).toBe(false)
      } finally {
        await driver.shutdown()
      }
    },
  )

  it('does not inherit safeExecute when a new tool_call reuses a toolCallId', async () => {
    const driver = new AcpDriver()
    try {
      const events: NormalizedEvent[] = []
      await driver.startRun(
        input('readonly reuse call'),
        {
          command: fixture,
          initTimeoutMs: 3000,
        },
        (event) => events.push(event),
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-reuse',
        summary: 'shell',
      })
      expect(events.some((event) => event.type === 'completed')).toBe(false)
    } finally {
      await driver.shutdown()
    }
  })

  it('still fails closed immediately on read-only edit stubs when deferral is enabled', async () => {
    const driver = new AcpDriver()
    try {
      const events: NormalizedEvent[] = []
      await driver.startRun(
        input('readonly edit'),
        {
          command: fixture,
          initTimeoutMs: 3000,
          deferReadOnlyExecuteStub: true,
        },
        (event) => events.push(event),
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-guard',
        summary: 'Write file',
      })
      expect(events.some((event) => event.type === 'progress')).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
    } finally {
      await driver.shutdown()
    }
  })

  it('fails closed when only rawName identifies a write tool', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'readonly raw name')
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))

    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: 'call-guard',
      summary: 'step: rm -rf build',
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.some(settled)).toBe(false)
  })

  it('allows write permissions automatically in auto mode', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'please write the file', {
      securityMode: 'auto',
    })
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
  })

  it('holds confirm-write permissions for a mid-run PIN and resolves them on approval', async () => {
    const driver = new AcpDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input('please write the file', { securityMode: 'confirm-write' }),
      { command: fixture, initTimeoutMs: 3000, requireMidRunPin: true },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: '900',
      summary: 'Edit file',
    })
    expect(events.some(settled)).toBe(false)

    await handle.respondApproval?.('900', true)
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
  })

  it('rejects a held confirm-write permission when the PIN is denied', async () => {
    const driver = new AcpDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input('please write the file', { securityMode: 'confirm-write' }),
      { command: fixture, initTimeoutMs: 3000, requireMidRunPin: true },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    await handle.respondApproval?.('900', false)
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision reject-once',
    })
  })

  it('auto-allows write permissions after pre-flight confirm-write approval', async () => {
    const driver = new AcpDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('please write the file', { securityMode: 'confirm-write' }),
      { command: fixture, initTimeoutMs: 3000 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
  })

  it('emits sanitized file and command progress targets', async () => {
    const fileDriver = new AcpDriver()
    const fileResult = await collect(fileDriver, 'target file')
    await waitFor(() => fileResult.events.some(settled))
    expect(
      fileResult.events.find((event) => event.type === 'progress'),
    ).toMatchObject({
      toolName: 'read',
      target: 'app.ts',
      targetKind: 'file',
    })
    await fileDriver.shutdown()

    const commandDriver = new AcpDriver()
    const commandEvents: NormalizedEvent[] = []
    await commandDriver.startRun(
      input('target command', { securityMode: 'auto' }),
      { command: fixture, initTimeoutMs: 3000 },
      (event) => commandEvents.push(event),
    )
    await waitFor(() => commandEvents.some(settled))
    expect(
      commandEvents.find((event) => event.type === 'progress'),
    ).toMatchObject({
      target: 'pnpm test',
      targetKind: 'command',
    })
    expect(JSON.stringify(commandEvents)).not.toContain('token')
    await commandDriver.shutdown()
  })

  it('resumes an existing session without emitting a new session binding', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'resume please', {
      externalSessionId: 'existing-session',
    })
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'session_bound')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Resumed session',
    })
  })

  it('sanitizes traversal paths in ACP progress and permission summaries using the run cwd', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aata-acp-progress-'))
    const traversal = `File ../../../../${workspace.replace(/^\/+/, '')}/src/app.ts`
    try {
      const driver = new AcpDriver()
      const events: NormalizedEvent[] = []
      await driver.startRun(
        input('traversal progress', {
          cwd: workspace,
          securityMode: 'auto',
        }),
        {
          command: fixture,
          initTimeoutMs: 3000,
          env: { ACP_MOCK_TRAVERSAL_SUMMARY: traversal },
        },
        (event) => events.push(event),
      )
      await waitFor(() => events.some(settled))
      expect(events.find((event) => event.type === 'progress')).toMatchObject({
        toolName: 'edit',
        summary: 'File src/app.ts',
      })

      const permissionEvents: NormalizedEvent[] = []
      await driver.startRun(
        input('traversal permission', { cwd: workspace }),
        {
          command: fixture,
          initTimeoutMs: 3000,
          env: { ACP_MOCK_TRAVERSAL_SUMMARY: traversal },
        },
        (event) => permissionEvents.push(event),
      )
      await waitFor(() =>
        permissionEvents.some((event) => event.type === 'needs_approval'),
      )
      expect(
        permissionEvents.find((event) => event.type === 'needs_approval'),
      ).toEqual({
        type: 'needs_approval',
        approvalId: '900',
        summary: 'File src/app.ts',
      })
      await waitFor(() => permissionEvents.some(settled))
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('ignores session/load history replay received before the new prompt', async () => {
    const driver = new AcpDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('hello', { externalSessionId: 'existing-session' }),
      {
        command: fixture,
        initTimeoutMs: 3000,
        env: { ACP_MOCK_REPLAY: '1' },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))

    const completed = events.filter(
      (event): event is Extract<NormalizedEvent, { type: 'completed' }> =>
        event.type === 'completed',
    )
    expect(completed).toHaveLength(1)
    expect(completed[0]?.rawText).toBe('Hello from ACP')

    const progress = events.filter(
      (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
        event.type === 'progress',
    )
    expect(progress).toHaveLength(1)
    expect(progress[0]).toMatchObject({
      toolName: 'search',
      summary: 'Searching',
    })

    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    expect(events.some((event) => event.type === 'session_bound')).toBe(false)
    expect(events.some((event) => event.type === 'error')).toBe(false)

    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('OLD_RESPONSE_MUST_NOT_APPEAR')
    expect(serialized).not.toContain('REPLAYED_TOOL_MUST_NOT_APPEAR')
  })

  it('maps max_tokens stop reasons to a completed event', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'maxtokens')
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Stopped: max_tokens',
    })
  })

  it('reports JSON-RPC prompt errors', async () => {
    const driver = new AcpDriver()
    const { events } = await collect(driver, 'error')
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'ACP_RPC_ERROR',
      recoverable: false,
    })
  })

  it('cancels via session/cancel and terminates the process', async () => {
    const driver = new AcpDriver()
    const { events, cancel } = await collect(driver, 'hang')
    await waitFor(() => events.some((event) => event.type === 'session_bound'))
    const started = Date.now()
    await cancel()
    await cancel()
    expect(Date.now() - started).toBeLessThan(4000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.some(settled)).toBe(false)
  })

  it.each([true, false])(
    'rejects the removed pauseOnWriteInConfirmMode key in healthcheck and startRun (%s)',
    async (legacyValue) => {
      const driver = new AcpDriver()
      const config = {
        command: '/missing/acp-binary',
        pauseOnWriteInConfirmMode: legacyValue,
      }

      const health = await driver.healthcheck(config)
      expect(health.ok).toBe(false)
      expect(health.detail).toContain('rename it to requireMidRunPin')

      const events: NormalizedEvent[] = []
      await expect(
        driver.startRun(
          input('hello', { externalSessionId: 'existing-session' }),
          config,
          (event) => events.push(event),
        ),
      ).rejects.toThrow(/rename it to requireMidRunPin/)
      expect(events).toEqual([])
    },
  )

  it('treats object-shaped capabilities as enabled and resumes with resume: {}', async () => {
    expect(hasAcpCapability({})).toBe(true)
    expect(hasAcpCapability({ load: {} })).toBe(true)
    expect(hasAcpCapability(true)).toBe(true)
    expect(hasAcpCapability(false)).toBe(false)
    expect(hasAcpCapability([])).toBe(false)
    expect(hasAcpCapability(null)).toBe(false)

    const driver = new AcpDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('resume please', { externalSessionId: 'existing-session' }),
      {
        command: fixture,
        initTimeoutMs: 3000,
        env: { ACP_MOCK_OBJECT_RESUME: '1' },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'session_bound')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Resumed session',
    })
  })

  it('applies sessionMode, model and effort via set_config_option with refreshed options', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aaa-acp-config-'))
    try {
      const logPath = join(dir, 'agy.log')
      const driver = new AcpDriver()
      const events: NormalizedEvent[] = []
      await driver.startRun(
        input('hello', { securityMode: 'auto' }),
        {
          command: antigravityFixture,
          args: ['acp'],
          initTimeoutMs: 3000,
          sessionMode: 'plan',
          model: 'agy-pro',
          effort: 'high',
          env: {
            AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
            AGY_MOCK_LOG: logPath,
          },
        },
        (event) => events.push(event),
      )
      await waitFor(() => events.some(settled))
      expect(events.some((event) => event.type === 'error')).toBe(false)
      expect(events.find((event) => event.type === 'completed')).toMatchObject({
        rawText: 'Antigravity answer',
      })
      const params = readLoggedRequests(logPath)
        .filter((entry) => entry['method'] === 'session/set_config_option')
        .map((entry) => entry['params'])
      expect(params).toContainEqual({
        sessionId: 'agy-session-1',
        configId: 'mode',
        value: 'plan',
      })
      expect(params).toContainEqual({
        sessionId: 'agy-session-1',
        configId: 'model',
        value: 'agy-pro',
      })
      expect(params).toContainEqual({
        sessionId: 'agy-session-1',
        configId: 'thought_level',
        value: 'high',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('applies sessionMode via set_mode when modes are advertised', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aaa-acp-mode-'))
    try {
      const logPath = join(dir, 'agy.log')
      const driver = new AcpDriver()
      const events: NormalizedEvent[] = []
      await driver.startRun(
        input('hello', { securityMode: 'auto' }),
        {
          command: antigravityFixture,
          args: ['acp'],
          initTimeoutMs: 3000,
          sessionMode: 'plan',
          env: {
            AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
            AGY_MOCK_LOG: logPath,
            AGY_MOCK_MODE_STYLE: 'modes',
          },
        },
        (event) => events.push(event),
      )
      await waitFor(() => events.some(settled))
      expect(events.some((event) => event.type === 'error')).toBe(false)
      expect(readLoggedRequests(logPath)).toContainEqual({
        event: 'request',
        method: 'session/set_mode',
        params: { sessionId: 'agy-session-1', modeId: 'plan' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['rpc auth', 'Authentication required'],
    ['rpc quota', 'Quota exceeded'],
  ])(
    'keeps generic ACP RPC errors scoped without Antigravity codes (%s)',
    async (prompt, expectedMessage) => {
      const driver = new AcpDriver()
      const { events } = await collect(driver, prompt)
      await waitFor(() => events.some(settled))
      const error = events.find((event) => event.type === 'error')
      expect(error).toMatchObject({
        code: 'ACP_RPC_ERROR',
        recoverable: false,
      })
      const message = (error as { message: string }).message
      expect(message).toContain(expectedMessage)
      expect(message).not.toContain('Antigravity')
      expect(message).not.toContain('agy')
    },
  )

  it('uses generic ACP model and option error codes for non-Antigravity sessions', async () => {
    const modelEvents: NormalizedEvent[] = []
    const modelDriver = new AcpDriver()
    await modelDriver.startRun(
      input('hello', { securityMode: 'auto' }),
      {
        command: fixture,
        initTimeoutMs: 3000,
        model: 'bad-model',
        env: {
          ACP_MOCK_CONFIG_OPTIONS: '1',
          ACP_MOCK_REJECT_MODEL: '1',
        },
      },
      (event) => modelEvents.push(event),
    )
    await waitFor(() => modelEvents.some(settled))
    const modelError = modelEvents.find((event) => event.type === 'error')
    expect(modelError).toMatchObject({
      code: 'ACP_MODEL_INVALID',
      recoverable: true,
    })
    const modelMessage = (modelError as { message: string }).message
    expect(modelMessage).not.toContain('Antigravity')
    expect(modelMessage).not.toContain('agy')

    const effortEvents: NormalizedEvent[] = []
    const effortDriver = new AcpDriver()
    await effortDriver.startRun(
      input('hello', { securityMode: 'auto' }),
      {
        command: fixture,
        initTimeoutMs: 3000,
        effort: 'xhigh',
        env: { ACP_MOCK_CONFIG_OPTIONS: '1' },
      },
      (event) => effortEvents.push(event),
    )
    await waitFor(() => effortEvents.some(settled))
    const effortError = effortEvents.find((event) => event.type === 'error')
    expect(effortError).toMatchObject({
      code: 'ACP_OPTION_UNSUPPORTED',
      recoverable: true,
    })
    const effortMessage = (effortError as { message: string }).message
    expect(effortMessage).not.toContain('Antigravity')
    expect(effortMessage).not.toContain('agy')
  })

  it.each([
    ['two-phase write', 'notas.txt', 'file'],
    ['two-phase edit', 'notas.txt', 'file'],
    ['two-phase read', 'hello.txt', 'file'],
    ['two-phase shell', 'ls', 'command'],
  ])(
    'enriches two-phase %s targets as an update event',
    async (prompt, expectedTarget, expectedKind) => {
      const driver = new AcpDriver()
      try {
        const { events } = await collect(driver, prompt, {
          securityMode: 'auto',
        })
        await waitFor(() => events.some(settled))
        const progress = events.filter(
          (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
            event.type === 'progress',
        )
        expect(progress.length).toBeGreaterThanOrEqual(2)
        const targetEvents = progress.filter(
          (event) => event.target !== undefined,
        )
        expect(targetEvents).toHaveLength(1)
        expect(targetEvents[0]).toMatchObject({
          target: expectedTarget,
          targetKind: expectedKind,
          isUpdate: true,
        })
        expect(targetEvents[0]?.target).not.toContain('/')
        expect(targetEvents[0]?.target).not.toBe('aata-opencode-probe')
      } finally {
        await driver.shutdown()
      }
    },
  )

  it('keeps sensitive two-phase targets sanitized to undefined', async () => {
    const driver = new AcpDriver()
    try {
      const { events } = await collect(driver, 'two-phase env', {
        securityMode: 'auto',
      })
      await waitFor(() => events.some(settled))
      const progress = events.filter(
        (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
          event.type === 'progress',
      )
      expect(progress.length).toBeGreaterThan(0)
      expect(progress.every((event) => event.target === undefined)).toBe(true)
      expect(JSON.stringify(progress)).not.toContain('.env')
    } finally {
      await driver.shutdown()
    }
  })

  it('allows safe read-only shell commands and permission requests', async () => {
    const updateDriver = new AcpDriver()
    try {
      const { events } = await collect(updateDriver, 'readonly safe shell')
      await waitFor(() => events.some(settled))
      expect(events.some((event) => event.type === 'needs_approval')).toBe(
        false,
      )
      expect(events.find((event) => event.type === 'progress')).toMatchObject({
        target: 'ls',
        targetKind: 'command',
      })
      expect(events.find((event) => event.type === 'completed')).toMatchObject({
        rawText: 'Safe shell completed',
      })
    } finally {
      await updateDriver.shutdown()
    }

    for (const [prompt, expected] of [
      ['permission safe shell', 'Safe shell allow-once'],
      ['permission safe title', 'Safe title allow-once'],
    ] as const) {
      const permissionDriver = new AcpDriver()
      try {
        const { events } = await collect(permissionDriver, prompt)
        await waitFor(() => events.some(settled))
        expect(events.some((event) => event.type === 'needs_approval')).toBe(
          false,
        )
        expect(
          events.find((event) => event.type === 'completed'),
        ).toMatchObject({
          rawText: expected,
        })
      } finally {
        await permissionDriver.shutdown()
      }
    }
  })

  it('fails closed on unsafe read-only shell commands and permissions', async () => {
    const updateDriver = new AcpDriver()
    try {
      const { events } = await collect(updateDriver, 'readonly unsafe shell')
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(
        events.find((event) => event.type === 'needs_approval'),
      ).toMatchObject({
        approvalId: 'call-unsafe-shell',
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
    } finally {
      await updateDriver.shutdown()
    }

    const permissionDriver = new AcpDriver()
    try {
      const { events } = await collect(
        permissionDriver,
        'permission unsafe shell',
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(
        events.find((event) => event.type === 'needs_approval'),
      ).toMatchObject({
        approvalId: '900',
        summary: 'run_command',
      })
      await waitFor(() => events.some(settled))
      expect(events.find((event) => event.type === 'completed')).toMatchObject({
        rawText: 'Unsafe shell reject-once',
      })
    } finally {
      await permissionDriver.shutdown()
    }
  })

  it('allows safe read-only execute calls with an in-workspace payload cwd', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aata-acp-cwd-'))
    try {
      for (const [prompt, expectedText] of [
        [
          'permission safe cwd workspace',
          'Permission cwd workspace allow-once',
        ],
        ['readonly safe cwd workspace', 'Safe cwd workspace completed'],
      ] as const) {
        const driver = new AcpDriver()
        try {
          const events: NormalizedEvent[] = []
          await driver.startRun(
            input(prompt, { cwd: workspace, securityMode: 'read-only' }),
            {
              command: fixture,
              initTimeoutMs: 3000,
              env: { ACP_MOCK_WORKSPACE: workspace },
            },
            (event) => events.push(event),
          )
          await waitFor(() => events.some(settled))
          expect(events.some((event) => event.type === 'needs_approval')).toBe(
            false,
          )
          expect(
            events.find((event) => event.type === 'completed'),
          ).toMatchObject({
            rawText: expectedText,
          })
        } finally {
          await driver.shutdown()
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('does not leak the raw cwd path in read-only progress or approval summaries', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aata-acp-cwd-leak-'))
    try {
      const driver = new AcpDriver()
      try {
        const events: NormalizedEvent[] = []
        await driver.startRun(
          input('readonly shell cwd leak', {
            cwd: workspace,
            securityMode: 'read-only',
          }),
          {
            command: fixture,
            initTimeoutMs: 3000,
            env: { ACP_MOCK_WORKSPACE: workspace },
          },
          (event) => events.push(event),
        )
        await waitFor(() =>
          events.some((event) => event.type === 'needs_approval'),
        )

        const progress = events.filter(
          (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
            event.type === 'progress',
        )
        expect(progress.length).toBeGreaterThan(0)
        for (const event of progress) {
          expect(event.summary).not.toContain(workspace)
        }
        const approval = events.find(
          (
            event,
          ): event is Extract<NormalizedEvent, { type: 'needs_approval' }> =>
            event.type === 'needs_approval',
        )
        expect(approval).toEqual({
          type: 'needs_approval',
          approvalId: 'call-shell-cwd-leak',
          summary: 'shell',
        })
        expect(JSON.stringify(events)).not.toContain(workspace)
      } finally {
        await driver.shutdown()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed on out-of-workspace or sensitive payload working directories', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aata-acp-cwd-'))
    try {
      for (const [prompt, expectedText] of [
        ['permission safe cwd outside', 'Permission cwd outside reject-once'],
        ['permission safe cwd ssh', 'Permission cwd ssh reject-once'],
        ['permission safe cwd ask', 'Permission cwd ask reject-once'],
        [
          'permission safe cwd capital outside',
          'Permission cwd capital reject-once',
        ],
        [
          'permission safe cwd traversal',
          'Permission cwd traversal reject-once',
        ],
        ['permission safe cwd home', 'Permission cwd home reject-once'],
      ] as const) {
        const driver = new AcpDriver()
        try {
          const events: NormalizedEvent[] = []
          await driver.startRun(
            input(prompt, { cwd: workspace, securityMode: 'read-only' }),
            { command: fixture, initTimeoutMs: 3000 },
            (event) => events.push(event),
          )
          await waitFor(() =>
            events.some((event) => event.type === 'needs_approval'),
          )
          expect(
            events.find((event) => event.type === 'needs_approval'),
          ).toEqual({
            type: 'needs_approval',
            approvalId: '900',
            summary: 'run_command',
          })
          await waitFor(() => events.some(settled))
          expect(
            events.find((event) => event.type === 'completed'),
          ).toMatchObject({
            rawText: expectedText,
          })
        } finally {
          await driver.shutdown()
        }
      }

      for (const [prompt, approvalId] of [
        ['readonly safe cwd outside', 'call-safe-cwd-outside'],
        ['readonly safe cwd ssh', 'call-safe-cwd-ssh'],
        ['readonly safe cwd ask', 'call-safe-cwd-ask'],
        ['readonly safe cwd capital outside', 'call-safe-cwd-capital'],
        ['readonly safe cwd input outside', 'call-safe-cwd-input'],
        ['readonly safe cwd args outside', 'call-safe-cwd-args'],
      ] as const) {
        const driver = new AcpDriver()
        try {
          const events: NormalizedEvent[] = []
          await driver.startRun(
            input(prompt, { cwd: workspace, securityMode: 'read-only' }),
            { command: fixture, initTimeoutMs: 3000 },
            (event) => events.push(event),
          )
          await waitFor(() =>
            events.some((event) => event.type === 'needs_approval'),
          )
          expect(
            events.find((event) => event.type === 'needs_approval'),
          ).toMatchObject({ approvalId })
          await new Promise((resolve) => setTimeout(resolve, 100))
          expect(events.some(settled)).toBe(false)
        } finally {
          await driver.shutdown()
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('healthchecks executables and reports missing binaries', async () => {
    const driver = new AcpDriver()
    expect((await driver.healthcheck({ command: fixture })).ok).toBe(true)
    expect(
      (await driver.healthcheck({ command: '/missing/acp-binary' })).ok,
    ).toBe(false)
    expect((await driver.healthcheck({})).ok).toBe(false)
  })
})
