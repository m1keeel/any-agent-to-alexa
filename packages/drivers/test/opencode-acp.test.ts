import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  formatToolProgressSpeech,
  parseConfig,
  type NormalizedEvent,
  type RunInput,
} from '@any-agent-alexa/core'
import {
  AcpDriver,
  OpenCodeDriver,
  parseOpenCodeVersion,
  type VersionDetectionResult,
} from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/opencode-acp-mock.mjs', import.meta.url),
)

function versioned(version: string): VersionDetectionResult {
  const parsed = parseOpenCodeVersion(version)
  if (parsed === null) {
    throw new Error(`bad test version ${version}`)
  }
  return { ok: true, version, major: parsed.major, parsed }
}

function driverFor(version = '2.0.14'): OpenCodeDriver {
  return new OpenCodeDriver({
    detectVersion: async () => versioned(version),
  })
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'oc2-run-1',
    prompt: 'hello',
    securityMode: 'read-only',
    ...overrides,
  }
}

async function collect(
  prompt: string,
  overrides: Partial<RunInput> = {},
  config: Record<string, unknown> = {},
  version = '2.0.14',
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = []
  const driver = driverFor(version)
  const handle = await driver.startRun(
    input({ prompt, ...overrides }),
    {
      opencodeBinary: fixture,
      acpInitTimeoutMs: 3000,
      ...config,
    },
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
  throw new Error('Timed out waiting for OpenCode ACP event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

function managerFor2x(
  securityMode: 'read-only' | 'auto' = 'read-only',
  options: {
    workspacePath?: string
    env?: Record<string, string>
  } = {},
): {
  manager: JobManager
  store: SqliteStore
} {
  const env = options.env ?? {}
  const config = parseConfig(
    {
      version: 1,
      alexa: {
        applicationId: 'amzn1.ask.skill.test',
        allowedUserIds: ['u1'],
        syncBudgetMs: 1000,
      },
      defaults: {
        agentId: 'opencode',
        ...(options.workspacePath !== undefined ? { workspaceId: 'lab' } : {}),
        securityMode,
        jobTimeoutMs: 5000,
      },
      agents: {
        opencode: {
          driver: 'opencode',
          displayName: 'OpenCode',
          aliases: ['opencode'],
          enabled: true,
          securityMode,
          driverConfig: {
            opencodeBinary: fixture,
            acpInitTimeoutMs: 3000,
            ...(Object.keys(env).length > 0 ? { env } : {}),
          },
        },
      },
      workspaces:
        options.workspacePath !== undefined
          ? {
              lab: {
                path: options.workspacePath,
                displayName: 'Lab',
              },
            }
          : {},
    },
    {},
  )
  const store = new SqliteStore(':memory:')
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: { getDriver: () => driverFor() },
  })
  return { manager, store }
}

describe('OpenCode 2.x over ACP', () => {
  it('emits enriched progress for the OpenCode 2.4.3 tool-call sequence', async () => {
    const { events } = await collect('tool sequence', { securityMode: 'auto' })
    await waitFor(() => events.some(settled))

    const progress = events.filter(
      (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
        event.type === 'progress',
    )
    expect(progress).toHaveLength(2)
    expect(progress[0]).toMatchObject({ toolName: 'shell', summary: 'shell' })
    expect(progress[0]?.target).toBeUndefined()
    expect(progress[0]?.summary).not.toContain('/Users/')
    expect(progress[0]?.summary).not.toContain('any-agent-alexa-voice-lab')
    expect(progress[1]).toMatchObject({
      toolName: 'shell',
      summary: 'ls -la',
      target: 'ls',
      targetKind: 'command',
      isUpdate: true,
    })
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Tool sequence done',
    })
  })

  it('persists one tool step and narrates a terminal command for the 2.4.3 sequence', async () => {
    const { manager, store } = managerFor2x('auto')
    try {
      const result = await manager.ask({
        userId: 'u1',
        locale: 'en-US',
        query: 'tool sequence',
      })
      expect(result.outcome).toBe('completed')
      const job = store.getJob(result.jobId ?? '')
      expect(job?.toolCallCount).toBe(1)
      expect(job?.lastToolName).toBe('shell')
      expect(job?.lastProgressTarget).toBe('ls')
      expect(job?.lastProgressTargetKind).toBe('command')

      const english = formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'OpenCode',
        toolName: job?.lastToolName,
        progressSummary: job?.progressSummary,
        toolCallCount: job?.toolCallCount ?? 0,
        target: job?.lastProgressTarget,
        targetKind: job?.lastProgressTargetKind,
      })
      expect(english).toContain('running commands with ls')
      expect(english).not.toContain('Running tool')

      const spanish = formatToolProgressSpeech({
        locale: 'es-ES',
        agentDisplayName: 'OpenCode',
        toolName: job?.lastToolName,
        progressSummary: job?.progressSummary,
        toolCallCount: job?.toolCallCount ?? 0,
        target: job?.lastProgressTarget,
        targetKind: job?.lastProgressTargetKind,
      })
      expect(spanish).toContain('ejecutando comandos con ls')
      expect(spanish).not.toContain('Running tool')
    } finally {
      await manager.shutdown()
      store.close()
    }
  })

  it.each([
    ['readonly write', 'call-write', 'Write file'],
    ['readonly delete', 'call-delete', 'Delete file'],
    ['readonly move', 'call-move', 'Move file'],
  ])(
    'fails closed immediately for a read-only %s phase-1 tool call',
    async (query, approvalId, summary) => {
      const { events } = await collect(query, {
        securityMode: 'read-only',
      })
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId,
        summary,
      })
      expect(events.some((event) => event.type === 'progress')).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
    },
  )

  it.each(['readonly shell', 'readonly shell cwd'])(
    'completes the gated read-only safe shell sequence without approval (%s)',
    async (query) => {
      const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
      try {
        const { events } = await collect(
          query,
          { cwd: workspace, securityMode: 'read-only' },
          { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
        )
        await waitFor(() => events.some(settled))

        expect(events.some((event) => event.type === 'needs_approval')).toBe(
          false,
        )
        const progress = events.filter(
          (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
            event.type === 'progress',
        )
        expect(progress).toHaveLength(2)
        expect(progress[0]).toMatchObject({
          toolName: 'shell',
          summary: 'shell',
        })
        expect(progress[0]?.target).toBeUndefined()
        expect(progress[1]).toMatchObject({
          toolName: 'shell',
          summary: 'ls -la',
          target: 'ls',
          targetKind: 'command',
          isUpdate: true,
        })
        expect(JSON.stringify(events)).not.toContain(workspace)
        expect(events.find((event) => event.type === 'completed')).toEqual({
          type: 'completed',
          rawText: 'OpenCode gated shell allow-once',
        })
      } finally {
        rmSync(workspace, { recursive: true, force: true })
      }
    },
  )

  it('allows a safe gated command supplied only by session/request_permission', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell permission',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() => events.some(settled))

      expect(events.some((event) => event.type === 'needs_approval')).toBe(
        false,
      )
      const progress = events.filter(
        (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
          event.type === 'progress',
      )
      expect(progress).toHaveLength(1)
      expect(progress[0]).toMatchObject({
        toolName: 'shell',
        summary: 'shell',
      })
      expect(JSON.stringify(events)).not.toContain(workspace)
      expect(events.find((event) => event.type === 'completed')).toEqual({
        type: 'completed',
        rawText: 'OpenCode gated shell allow-once',
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    ['sensitive command', {}],
    ['redirect', { OPENCODE_ACP_MOCK_COMMAND: 'ls > out.txt' }],
    ['outside cwd', { OPENCODE_ACP_MOCK_CWD: '/etc' }],
  ] as const)(
    'fails closed on an unsafe gated shell update without leaking cwd (%s)',
    async (_label, extraEnv) => {
      const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
      try {
        const { events } = await collect(
          'readonly shell unsafe',
          { cwd: workspace, securityMode: 'read-only' },
          {
            env: {
              OPENCODE_ACP_MOCK_WORKSPACE: workspace,
              ...extraEnv,
            },
          },
        )
        await waitFor(() =>
          events.some((event) => event.type === 'needs_approval'),
        )
        expect(events.find((event) => event.type === 'needs_approval')).toEqual(
          {
            type: 'needs_approval',
            approvalId: 'call-shell-unsafe',
            summary: 'shell',
          },
        )
        expect(JSON.stringify(events)).not.toContain(workspace)
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(events.some(settled)).toBe(false)
      } finally {
        rmSync(workspace, { recursive: true, force: true })
      }
    },
  )

  it('completes gated read-only shell via JobManager and records enriched progress', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    const { manager, store } = managerFor2x('read-only', {
      workspacePath: workspace,
      env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace },
    })
    try {
      const result = await manager.ask({
        userId: 'u1',
        locale: 'en-US',
        query: 'readonly shell cwd',
      })
      expect(result.outcome).toBe('completed')
      const job = store.getJob(result.jobId ?? '')
      expect(job?.status).toBe('completed')
      expect(job?.toolCallCount).toBe(1)
      expect(job?.lastToolName).toBe('shell')
      expect(job?.lastProgressTarget).toBe('ls')
      expect(job?.lastProgressTargetKind).toBe('command')
      expect(job?.progressSummary).toBe('ls -la')
      expect(JSON.stringify(job)).not.toContain(workspace)
      expect(result.speechText).not.toContain(workspace)
    } finally {
      await manager.shutdown()
      store.close()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed with READ_ONLY_WRITE_DENIED for an unsafe gated shell without leaking cwd', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    const { manager, store } = managerFor2x('read-only', {
      workspacePath: workspace,
      env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace },
    })
    try {
      const result = await manager.ask({
        userId: 'u1',
        locale: 'en-US',
        query: 'readonly shell unsafe',
      })
      expect(result.outcome).toBe('error')
      expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
      const job = store.getJob(result.jobId ?? '')
      expect(job?.status).toBe('failed')
      expect(job?.errorCode).toBe('READ_ONLY_WRITE_DENIED')
      expect(job?.errorMessage).toBe('Write approval denied: shell')
      expect(job?.errorMessage).not.toContain(workspace)
      expect(result.speechText).not.toContain(workspace)
    } finally {
      await manager.shutdown()
      store.close()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed when a deferred execute stub reaches terminal status without a command', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell unresolved terminal',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-shell-unresolved-terminal',
        summary: 'shell',
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed when a deferred execute stub ends the turn unresolved', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    const { manager, store } = managerFor2x('read-only', {
      workspacePath: workspace,
      env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace },
    })
    try {
      const result = await manager.ask({
        userId: 'u1',
        locale: 'en-US',
        query: 'readonly shell unresolved',
      })
      expect(result.outcome).toBe('error')
      expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
      const job = store.getJob(result.jobId ?? '')
      expect(job?.status).toBe('failed')
      expect(job?.errorCode).toBe('READ_ONLY_WRITE_DENIED')
      expect(job?.errorMessage).toBe('Write approval denied: shell')
      expect(job?.errorMessage).not.toContain(workspace)
      expect(result.speechText).not.toContain(workspace)
    } finally {
      await manager.shutdown()
      store.close()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed when a title-only execute stub ends the turn unresolved', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell title unresolved',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      const approval = events.find(
        (
          event,
        ): event is Extract<NormalizedEvent, { type: 'needs_approval' }> =>
          event.type === 'needs_approval',
      )
      expect(approval).toMatchObject({
        type: 'needs_approval',
        approvalId: 'call-shell-title-unresolved',
      })
      expect(approval?.summary).not.toContain(workspace)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed immediately for a gated execute stub without a toolCallId', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell no id',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'acp-readonly-violation',
        summary: 'shell',
      })
      expect(events.some((event) => event.type === 'progress')).toBe(false)
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed on an unsafe update after a safe permission was approved', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell permission then unsafe',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-shell-permission-then-unsafe',
        summary: 'shell',
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed on the unresolved stub among multiple concurrent execute stubs', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell multi unresolved',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-multi-unresolved',
        summary: 'shell',
      })
      const progress = events.filter(
        (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
          event.type === 'progress',
      )
      expect(progress).toContainEqual(
        expect.objectContaining({
          summary: 'ls -la',
          target: 'ls',
          targetKind: 'command',
          isUpdate: true,
        }),
      )
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('fails closed on the unsafe stub among multiple concurrent execute stubs', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'aaa-opencode-gated-'))
    try {
      const { events } = await collect(
        'readonly shell multi unsafe',
        { cwd: workspace, securityMode: 'read-only' },
        { env: { OPENCODE_ACP_MOCK_WORKSPACE: workspace } },
      )
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId: 'call-multi-unsafe',
        summary: 'shell',
      })
      const progress = events.filter(
        (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
          event.type === 'progress',
      )
      expect(progress).toContainEqual(
        expect.objectContaining({
          summary: 'ls -la',
          target: 'ls',
          targetKind: 'command',
          isUpdate: true,
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
      expect(JSON.stringify(events)).not.toContain(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('selects ACP automatically, creates a session and completes', async () => {
    const { events } = await collect('hello')
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'oc2-session',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'OpenCode 2 answer',
    })
  })

  it('falls back to session/new when session/load is refused for another folder', async () => {
    const { events } = await collect('hello', {
      externalSessionId: 'old-folder-session',
    })
    await waitFor(() => events.some(settled))

    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'oc2-session',
    })
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'OpenCode 2 answer',
    })
  })

  it('reports ACP retries as progress and ignores unknown notifications', async () => {
    const { events } = await collect('retry please')
    await waitFor(() => events.some(settled))

    expect(
      events.find(
        (event) =>
          event.type === 'progress' && event.summary.includes('retrying'),
      ),
    ).toBeDefined()
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Retried successfully',
    })
  })

  it('maps rate-limit provider errors to a recoverable actionable error', async () => {
    const { events } = await collect('quota please')
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'error')).toMatchObject({
      type: 'error',
      code: 'OPENCODE_PROVIDER_LIMIT',
      recoverable: true,
    })
    const error = events.find((event) => event.type === 'error')
    expect((error as { message: string }).message).toContain(
      'plan or provider credits',
    )
  })

  it('maps a rate_limit stop reason to a recoverable provider error', async () => {
    const { events } = await collect('ratelimit please')
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'OPENCODE_PROVIDER_LIMIT',
      recoverable: true,
    })
  })

  it('prioritizes OpenCode provider classifications for stopReason error payloads', async () => {
    const { events } = await collect('stopreason quota')
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'OPENCODE_PROVIDER_LIMIT',
      recoverable: true,
    })
  })

  it('maps free-model refusals to an actionable paid-model error', async () => {
    const { events } = await collect('free model please')
    await waitFor(() => events.some(settled))

    const error = events.find((event) => event.type === 'error')
    expect(error).toMatchObject({
      code: 'OPENCODE_FREE_MODEL_REFUSED',
      recoverable: true,
    })
    expect((error as { message: string }).message).toContain('opencode.json')
    expect((error as { message: string }).message).toContain('paid model')
  })

  it('handles permission requests with the shared ACP path', async () => {
    const { events } = await collect('write a file')
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: '901',
      summary: 'Edit file',
    })
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'OpenCode decision reject-once',
    })
  })

  it('cancels the ACP child cleanly', async () => {
    const { events, cancel } = await collect('hang')
    await waitFor(() => events.some((event) => event.type === 'session_bound'))
    await cancel()
    await cancel()
    expect(events.some(settled)).toBe(false)
  })

  it('forces the mandatory OpenCode ACP environment over user env', async () => {
    const { events } = await collect(
      'hello',
      {},
      {
        env: {
          OPENCODE_CLIENT: 'wrong',
          OPENCODE_ENABLE_QUESTION_TOOL: 'true',
        },
      },
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'OpenCode 2 answer',
    })
  })

  it('reuses ACP for an explicit transport=acp on OpenCode 1.x', async () => {
    const { events } = await collect(
      'hello',
      {},
      { transport: 'acp' },
      '1.18.31',
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'OpenCode 2 answer',
    })
  })

  it.each([
    ['read-only', true],
    ['confirm-write', false],
    ['auto', false],
  ] as const)(
    'injects read-only OPENCODE_CONFIG_CONTENT only for read-only 2.x runs (%s)',
    async (securityMode, expectsReadOnlyConfig) => {
      const spy = vi
        .spyOn(AcpDriver.prototype, 'startRun')
        .mockResolvedValue({ cancel: async () => undefined })
      try {
        const driver = driverFor('2.0.14')
        await driver.startRun(
          input({ securityMode }),
          {
            opencodeBinary: fixture,
            acpInitTimeoutMs: 3000,
          },
          () => undefined,
        )
        const config = spy.mock.calls[0]?.[1] as Record<string, unknown>
        const env = config['env'] as Record<string, string>
        if (expectsReadOnlyConfig) {
          expect(config['deferReadOnlyExecuteStub']).toBe(true)
          expect(typeof env['OPENCODE_CONFIG_CONTENT']).toBe('string')
          expect(
            JSON.parse(env['OPENCODE_CONFIG_CONTENT'] ?? ''),
          ).toMatchObject({
            permission: { shell: 'ask', edit: 'deny' },
          })
        } else {
          expect(config['deferReadOnlyExecuteStub']).toBeUndefined()
          expect(env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
        }
      } finally {
        spy.mockRestore()
      }
    },
  )

  it('does not enable the deferred read-only gate for OpenCode 1.x ACP runs', async () => {
    const spy = vi
      .spyOn(AcpDriver.prototype, 'startRun')
      .mockResolvedValue({ cancel: async () => undefined })
    try {
      const driver = driverFor('1.18.31')
      await driver.startRun(
        input({ securityMode: 'read-only' }),
        {
          opencodeBinary: fixture,
          acpInitTimeoutMs: 3000,
          transport: 'acp',
        },
        () => undefined,
      )
      const config = spy.mock.calls[0]?.[1] as Record<string, unknown>
      const env = config['env'] as Record<string, string>
      expect(config['deferReadOnlyExecuteStub']).toBeUndefined()
      expect(env['OPENCODE_CONFIG_CONTENT']).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('merges read-only OpenCode config into user OPENCODE_CONFIG_CONTENT in the spawned env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aaa-opencode-env-'))
    try {
      const envLogPath = join(dir, 'env.log')
      const userConfig = JSON.stringify({
        model: 'custom/model',
        permission: { shell: 'allow', '*': 'allow' },
        agent: {
          plan: {
            permission: { shell: 'allow', edit: 'allow' },
          },
        },
      })
      const { events } = await collect(
        'hello',
        { securityMode: 'read-only' },
        {
          env: {
            OPENCODE_ACP_MOCK_ENV_LOG: envLogPath,
            OPENCODE_CONFIG_CONTENT: userConfig,
          },
        },
      )
      await waitFor(() => events.some(settled))
      expect(events.some((event) => event.type === 'error')).toBe(false)

      const entries = readFileSync(envLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const envEntry = entries.find((entry) => entry['event'] === 'env')
      expect(typeof envEntry?.['OPENCODE_CONFIG_CONTENT']).toBe('string')
      const merged = JSON.parse(
        envEntry?.['OPENCODE_CONFIG_CONTENT'] as string,
      ) as Record<string, unknown>
      expect(merged['model']).toBe('custom/model')
      expect(merged['permission']).toMatchObject({
        '*': 'allow',
        shell: 'ask',
        edit: 'deny',
      })
      const agent = merged['agent'] as Record<string, unknown>
      const plan = agent['plan'] as Record<string, unknown> | undefined
      expect(plan?.['permission']).toMatchObject({
        shell: 'ask',
        edit: 'deny',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['read-only', 'auto'] as const)(
    'clamps top-level permissions in read-only mode but preserves them in auto (%s)',
    async (securityMode) => {
      const dir = mkdtempSync(join(tmpdir(), 'aaa-opencode-env-'))
      try {
        const envLogPath = join(dir, 'env.log')
        const userConfig = JSON.stringify({
          permissions: {
            shell: 'allow',
            edit: 'allow',
            read: 'allow',
          },
        })
        const { events } = await collect(
          'hello',
          { securityMode },
          {
            env: {
              OPENCODE_ACP_MOCK_ENV_LOG: envLogPath,
              OPENCODE_CONFIG_CONTENT: userConfig,
            },
          },
        )
        await waitFor(() => events.some(settled))
        expect(events.some((event) => event.type === 'error')).toBe(false)

        const entries = readFileSync(envLogPath, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        const envEntry = entries.find((entry) => entry['event'] === 'env')
        if (securityMode === 'read-only') {
          const merged = JSON.parse(
            envEntry?.['OPENCODE_CONFIG_CONTENT'] as string,
          ) as Record<string, unknown>
          expect(merged['permissions']).toMatchObject({
            shell: 'ask',
            edit: 'deny',
            read: 'allow',
          })
          expect(merged['permission']).toMatchObject({
            shell: 'ask',
            edit: 'deny',
          })
        } else {
          expect(envEntry?.['OPENCODE_CONFIG_CONTENT']).toBe(userConfig)
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('replaces malformed user OPENCODE_CONFIG_CONTENT with read-only rules in read-only mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aaa-opencode-env-'))
    try {
      const envLogPath = join(dir, 'env.log')
      const { events } = await collect(
        'hello',
        { securityMode: 'read-only' },
        {
          env: {
            OPENCODE_ACP_MOCK_ENV_LOG: envLogPath,
            OPENCODE_CONFIG_CONTENT: '{not json',
          },
        },
      )
      await waitFor(() => events.some(settled))

      const entries = readFileSync(envLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const envEntry = entries.find((entry) => entry['event'] === 'env')
      expect(
        JSON.parse(envEntry?.['OPENCODE_CONFIG_CONTENT'] as string),
      ).toEqual({
        permission: { shell: 'ask', edit: 'deny' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves auto-mode user OPENCODE_CONFIG_CONTENT in the spawned env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aaa-opencode-env-'))
    try {
      const envLogPath = join(dir, 'env.log')
      const userConfig = JSON.stringify({
        permission: { shell: 'allow' },
      })
      const { events } = await collect(
        'hello',
        { securityMode: 'auto' },
        {
          env: {
            OPENCODE_ACP_MOCK_ENV_LOG: envLogPath,
            OPENCODE_CONFIG_CONTENT: userConfig,
          },
        },
      )
      await waitFor(() => events.some(settled))

      const entries = readFileSync(envLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const envEntry = entries.find((entry) => entry['event'] === 'env')
      expect(envEntry?.['OPENCODE_CONFIG_CONTENT']).toBe(userConfig)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards keepAliveMs to the ACP driver', async () => {
    const spy = vi
      .spyOn(AcpDriver.prototype, 'startRun')
      .mockResolvedValue({ cancel: async () => undefined })
    try {
      const driver = driverFor('2.0.14')
      await driver.startRun(
        input(),
        {
          opencodeBinary: fixture,
          acpInitTimeoutMs: 3000,
          keepAliveMs: 4321,
        },
        () => undefined,
      )
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ keepAliveMs: 4321 }),
        expect.any(Function),
      )
    } finally {
      spy.mockRestore()
    }
  })

  it.each([
    ['read-only', true],
    ['confirm-write', false],
    ['auto', false],
  ] as const)(
    'selects plan session mode only for read-only OpenCode 2.x runs (%s)',
    async (securityMode, expectsPlan) => {
      const dir = mkdtempSync(join(tmpdir(), 'aaa-opencode-mode-'))
      try {
        const logPath = join(dir, 'requests.log')
        const { events } = await collect(
          'hello',
          { securityMode },
          { env: { OPENCODE_ACP_MOCK_LOG: logPath } },
        )
        await waitFor(() => events.some(settled))
        expect(events.some((event) => event.type === 'error')).toBe(false)

        const requests = existsSync(logPath)
          ? readFileSync(logPath, 'utf8')
              .split('\n')
              .filter((line) => line.trim() !== '')
              .map((line) => JSON.parse(line) as Record<string, unknown>)
          : []
        if (expectsPlan) {
          expect(requests).toEqual([
            {
              event: 'request',
              method: 'session/set_config_option',
              params: {
                sessionId: 'oc2-session',
                configId: 'mode',
                value: 'plan',
              },
            },
          ])
        } else {
          expect(requests).toEqual([])
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('healthchecks 2.x with an ACP initialize handshake', async () => {
    const result = await driverFor().healthcheck({
      opencodeBinary: fixture,
      acpInitTimeoutMs: 3000,
    })
    expect(result).toMatchObject({ ok: true })
    expect(result.detail).toContain('ACP initialize handshake succeeded')
  })

  it('reports an actionable ACP healthcheck failure for a missing binary', async () => {
    const result = await driverFor().healthcheck({
      opencodeBinary: '/missing/opencode-binary',
      acpInitTimeoutMs: 1000,
    })
    expect(result).toMatchObject({ ok: false })
    expect(result.detail).toContain('Cannot')
    expect(result.detail).toContain('/missing/opencode-binary')
  })

  it('fails closed when 2.x is forced onto HTTP', async () => {
    const driver = driverFor()
    await expect(
      driver.startRun(
        input(),
        { opencodeBinary: fixture, transport: 'http' },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'OPENCODE_TRANSPORT_MISMATCH' })
    await expect(
      driver.healthcheck({ opencodeBinary: fixture, transport: 'http' }),
    ).resolves.toMatchObject({ ok: false })
  })
})
