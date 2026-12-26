import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  NotificationDispatcher,
  SqliteStore,
  dialogMessage,
  type AgentDriver,
  type BridgeConfig,
  type NormalizedEvent,
  type NotificationChannel,
  type NotificationEvent,
  type NotificationEventType,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

afterEach(async () => {
  try {
    for (const manager of managers.splice(0)) {
      await manager.shutdown()
    }
    for (const store of stores.splice(0)) {
      store.close()
    }
  } finally {
    vi.useRealTimers()
  }
})

beforeEach(() => {
  vi.useFakeTimers()
})

function createDriver(
  options: {
    onStart?: (input: RunInput, emit: (event: NormalizedEvent) => void) => void
  } = {},
): {
  driver: AgentDriver
  emit: (event: NormalizedEvent) => void
  started: boolean
} {
  let captured: ((event: NormalizedEvent) => void) | undefined
  let started = false
  const driver: AgentDriver = {
    kind: 'generic-cli',
    capabilities: {
      streaming: true,
      resumeSession: true,
      cancel: true,
      readOnlyFlag: false,
      approvalGate: false,
    },
    async healthcheck() {
      return { ok: true }
    },
    async startRun(input, _config, emit): Promise<RunHandle> {
      captured = emit
      started = true
      options.onStart?.(input, emit)
      return { cancel: async () => undefined }
    },
  }
  return {
    driver,
    emit: (event) => captured?.(event),
    get started() {
      return started
    },
  }
}

function setup(options: {
  driver: AgentDriver
  syncBudgetMs?: number
  configure?: (input: Record<string, unknown>) => void
}): { manager: JobManager; store: SqliteStore; config: BridgeConfig } {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: 'read-only',
      jobTimeoutMs: 60_000,
    }
    options.configure?.(input)
  })
  const store = new SqliteStore(':memory:')
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: { getDriver: () => options.driver },
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config }
}

describe('progress detail and Wait-on-Check', () => {
  it('speaks smart progress and stores the sanitized target', async () => {
    const { driver, emit } = createDriver({
      onStart: (_input, onEvent) => {
        onEvent({
          type: 'progress',
          toolName: 'edit',
          summary: 'Editing files',
          target: '/repo/src/app.ts',
          targetKind: 'file',
        })
      },
    })
    const { manager, store } = setup({ driver })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await askPromise
    expect(result.outcome).toBe('pending')
    expect(result.speechText).toContain('Claude Code is editing app.ts')
    expect(result.speechText).toContain(
      dialogMessage('en-US', 'pendingContinuePrompt'),
    )
    const job = store.getJob(result.jobId ?? '')
    expect(job?.lastProgressTarget).toBe('app.ts')
    expect(job?.lastProgressTargetKind).toBe('file')
    emit({ type: 'completed', rawText: 'done' })
    await vi.advanceTimersByTimeAsync(10)
  })

  it('never persists or speaks sensitive targets', async () => {
    const { driver } = createDriver({
      onStart: (_input, onEvent) => {
        onEvent({
          type: 'progress',
          toolName: 'edit',
          summary: 'Editing .env',
          target: '/repo/.env',
          targetKind: 'file',
        })
      },
    })
    const { manager, store } = setup({ driver })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit env',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await askPromise
    expect(result.speechText).not.toContain('.env')
    expect(result.speechText).toContain('Claude Code is editing code')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.lastProgressTarget).toBeNull()
    expect(job?.lastProgressTargetKind).toBeNull()
  })

  it('waits on check and returns the final answer when the job completes', async () => {
    const { driver, emit } = createDriver()
    const { manager } = setup({ driver, syncBudgetMs: 1000 })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'run tests',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')

    const waitPromise = manager.waitForStatus({
      userId: 'u1',
      locale: 'en-US',
      waitBudgetMs: 1000,
    })
    await vi.advanceTimersByTimeAsync(200)
    emit({ type: 'completed', rawText: 'Everything passes.' })
    await vi.advanceTimersByTimeAsync(10)
    const result = await waitPromise
    expect(result.found).toBe(true)
    expect(result.status).toBe('completed')
    expect(result.speechText).toBe('Everything passes.')
  })

  it('returns latest smart progress and fires onProgress while still running', async () => {
    const { driver, emit } = createDriver()
    const { manager } = setup({ driver, syncBudgetMs: 1000 })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    emit({
      type: 'progress',
      toolName: 'edit',
      summary: 'Editing files',
      target: '/repo/src/app.ts',
      targetKind: 'file',
    })

    const updates: string[] = []
    const waitPromise = manager.waitForStatus({
      userId: 'u1',
      locale: 'en-US',
      waitBudgetMs: 300,
      onProgress: (info) => updates.push(info.speechText),
    })
    emit({
      type: 'progress',
      toolName: 'read',
      summary: 'Reading files',
      target: '/repo/README.md',
      targetKind: 'file',
    })
    await vi.advanceTimersByTimeAsync(300)
    const result = await waitPromise
    expect(result.status).toBe('running')
    expect(result.speechText).toContain('Claude Code is reading README.md')
    expect(result.speechText).toContain(
      dialogMessage('en-US', 'pendingContinuePrompt'),
    )
    expect(updates.some((text) => text.includes('reading README.md'))).toBe(
      true,
    )
  })
})

describe('opt-in job.progress notifications', () => {
  function setupNotifications(options: {
    driver: AgentDriver
    progress?: Record<string, unknown>
    events?: readonly NotificationEventType[]
    channelEvents?: readonly NotificationEventType[]
  }): {
    manager: JobManager
    store: SqliteStore
    events: NotificationEvent[]
    dispatcher: NotificationDispatcher
  } {
    const events: NotificationEvent[] = []
    const config = makeConfig((input) => {
      ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 1000
      ;(input['defaults'] as Record<string, unknown>) = {
        agentId: 'claude',
        securityMode: 'read-only',
        jobTimeoutMs: 60_000,
      }
      input['notifications'] = {
        enabled: true,
        ...(options.events !== undefined
          ? { events: [...options.events] }
          : {}),
        ...(options.progress !== undefined
          ? { progress: options.progress }
          : {}),
      }
    })
    const store = new SqliteStore(':memory:')
    const channel: NotificationChannel = {
      id: 'capture',
      type: 'webhook',
      ...(options.channelEvents !== undefined
        ? { events: options.channelEvents }
        : {}),
      send: async (event) => {
        events.push(event)
        return { channelId: 'capture', channelType: 'webhook', status: 'sent' }
      },
    }
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel],
      store,
    })
    const manager = new JobManager({
      config,
      store,
      resolver: new AgentWorkspaceResolver(config, store),
      registry: { getDriver: () => options.driver },
      notifications: dispatcher,
    })
    stores.push(store)
    managers.push(manager)
    return { manager, store, events, dispatcher }
  }

  it('is disabled by default', async () => {
    const { driver, emit } = createDriver()
    const { manager, events, dispatcher } = setupNotifications({ driver })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests',
      target: 'pnpm test',
      targetKind: 'command',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(0)
  })

  it('throttles, respects phase changes and maxUpdatesPerJob when detached', async () => {
    const { driver, emit } = createDriver({
      onStart: (_input, onEvent) => {
        onEvent({
          type: 'progress',
          toolName: 'bash',
          summary: 'Running tests',
          target: 'pnpm test',
          targetKind: 'command',
        })
      },
    })
    const { manager, events, dispatcher } = setupNotifications({
      driver,
      events: ['job.progress'],
      progress: {
        enabled: true,
        minIntervalMs: 5000,
        onlyOnPhaseChange: true,
        maxUpdatesPerJob: 2,
      },
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')
    // Progress from the initial voice turn and the open-prompt window is suppressed.
    await dispatcher.flush()
    expect(events).toHaveLength(0)
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests again',
      target: 'pnpm test',
      targetKind: 'command',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(0)

    // Once the voice poll grace window expires, safe progress may notify.
    await vi.advanceTimersByTimeAsync(20_001)
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests after grace',
      target: 'pnpm test',
      targetKind: 'command',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe('job.progress')
    expect(events[0]?.message.spokenText).toContain(
      'Claude Code is still working',
    )
    expect(events[0]?.message.spokenText).toContain('pnpm test')

    // Same phase is skipped even after the interval.
    await vi.advanceTimersByTimeAsync(5000)
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running another command',
      target: 'git status',
      targetKind: 'command',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(5000)
    emit({
      type: 'progress',
      toolName: 'edit',
      summary: 'Editing files',
      target: '/repo/src/app.ts',
      targetKind: 'file',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(5000)
    emit({
      type: 'progress',
      toolName: 'grep',
      summary: 'Searching project',
      target: 'files',
      targetKind: 'file',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(2)
  })

  it('does not dispatch or audit job.progress without a subscriber', async () => {
    const { driver, emit } = createDriver()
    const { manager, events, dispatcher, store } = setupNotifications({
      driver,
      progress: {
        enabled: true,
        minIntervalMs: 5000,
        onlyOnPhaseChange: false,
        maxUpdatesPerJob: 5,
      },
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(20_001)
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests',
      target: 'pnpm test',
      targetKind: 'command',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(0)
    expect(dispatcher.hasSubscriber('job.progress')).toBe(false)
    expect(
      store
        .listAuditLogs(100)
        .some((log) => log['action'] === 'notification.dispatch'),
    ).toBe(false)

    const override = setupNotifications({
      driver,
      channelEvents: ['job.progress'],
      progress: {
        enabled: true,
        minIntervalMs: 5000,
        onlyOnPhaseChange: false,
        maxUpdatesPerJob: 5,
      },
    })
    const overrideAsk = override.manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await overrideAsk
    await vi.advanceTimersByTimeAsync(20_001)
    emit({
      type: 'progress',
      toolName: 'edit',
      summary: 'Editing files',
      target: '/repo/src/app.ts',
      targetKind: 'file',
    })
    await override.dispatcher.flush()
    expect(override.dispatcher.hasSubscriber('job.progress')).toBe(true)
    expect(override.events).toHaveLength(1)
  })

  it('suppresses progress notifications during active polling until detached', async () => {
    const { driver, emit } = createDriver()
    const { manager, events, dispatcher } = setupNotifications({
      driver,
      events: ['job.progress'],
      progress: {
        enabled: true,
        minIntervalMs: 5000,
        onlyOnPhaseChange: false,
        maxUpdatesPerJob: 5,
      },
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'work',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise

    const waitPromise = manager.waitForStatus({
      userId: 'u1',
      locale: 'en-US',
      waitBudgetMs: 1000,
    })
    emit({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests',
      target: 'pnpm test',
      targetKind: 'command',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await waitPromise
    await dispatcher.flush()
    expect(events).toHaveLength(0)

    emit({
      type: 'progress',
      toolName: 'edit',
      summary: 'Editing files',
      target: '/repo/src/app.ts',
      targetKind: 'file',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(0)

    await manager.detachFromVoice('u1')
    await vi.advanceTimersByTimeAsync(5000)
    emit({
      type: 'progress',
      toolName: 'grep',
      summary: 'Searching project',
      target: '/repo/src',
      targetKind: 'file',
    })
    await dispatcher.flush()
    expect(events).toHaveLength(1)
  })
})
