import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  NotificationDispatcher,
  SqliteStore,
  hashPin,
  type AgentDriver,
  type BridgeConfig,
  type NormalizedEvent,
  type NotificationChannel,
  type NotificationEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

interface SetupOptions {
  driver: AgentDriver
  syncBudgetMs?: number
  jobTimeoutMs?: number
  configure?: (input: Record<string, unknown>) => void
}

function setup(options: SetupOptions): {
  manager: JobManager
  store: SqliteStore
  config: BridgeConfig
  dispatcher: NotificationDispatcher
  events: NotificationEvent[]
} {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: 'auto',
      jobTimeoutMs: options.jobTimeoutMs ?? 5000,
    }
    input['outbound'] = { alexa: { enabled: true, mode: 'announce' } }
    input['notifications'] = {
      enabled: true,
      events: ['job.completed', 'job.failed', 'job.needs_approval'],
    }
    options.configure?.(input)
  })
  const store = new SqliteStore(':memory:')
  const events: NotificationEvent[] = []
  const channel: NotificationChannel = {
    id: 'capture',
    type: 'webhook',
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
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: { getDriver: () => options.driver },
    notifications: dispatcher,
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config, dispatcher, events }
}

function handle(
  cancel: () => Promise<void> = async () => undefined,
  respondApproval?: (approvalId: string, approved: boolean) => Promise<void>,
): RunHandle {
  return {
    cancel,
    ...(respondApproval !== undefined ? { respondApproval } : {}),
  }
}

function fakeDriver(
  start: (
    input: RunInput,
    emit: (event: NormalizedEvent) => void,
  ) => Promise<RunHandle>,
  approvalGate = false,
): AgentDriver {
  return {
    kind: 'generic-cli',
    capabilities: {
      streaming: true,
      resumeSession: false,
      cancel: true,
      readOnlyFlag: false,
      approvalGate,
    },
    async healthcheck() {
      return { ok: true }
    },
    startRun(input, _config, emit) {
      return start(input, emit)
    },
  }
}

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

describe('JobManager outbound notifications', () => {
  it('does not notify for a job answered inside the sync budget', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'Fast answer.' })
      }, 20)
      return handle()
    })
    const { manager, dispatcher, events } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    await vi.advanceTimersByTimeAsync(20)
    const result = await resultPromise
    expect(result.outcome).toBe('completed')
    await dispatcher.flush()
    expect(events).toHaveLength(0)
  })

  it('notifies when a background job completes after the sync budget', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'Background answer.' })
      }, 1100)
      return handle()
    })
    const { manager, dispatcher, events, store } = setup({
      driver,
      syncBudgetMs: 1000,
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'check the tests',
      deviceId: 'amzn1.ask.device.office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(events).toHaveLength(1)

    const event = events[0]!
    expect(event.event).toBe('job.completed')
    expect(event.locale).toBe('es-ES')
    expect(event.job.deviceId).toBe('amzn1.ask.device.office')
    expect(event.message.spokenText).toContain('La tarea de Claude Code')
    expect(store.getJob(result.jobId ?? '')?.deviceId).toBe(
      'amzn1.ask.device.office',
    )
    expect(store.getUserContext('u1')?.lastDeviceId).toBe(
      'amzn1.ask.device.office',
    )
    expect(
      store
        .listAuditLogs(50)
        .some(
          (log) =>
            log['action'] === 'notification.dispatch' &&
            log['outcome'] === 'sent',
        ),
    ).toBe(true)
  })

  it('notifies when a background job fails after the sync budget', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'error',
          code: 'DRIVER_FAILED',
          message: 'boom',
          recoverable: false,
        })
      }, 1100)
      return handle()
    })
    const { manager, dispatcher, events } = setup({
      driver,
      syncBudgetMs: 1000,
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe('job.failed')
    expect(events[0]?.error).toMatchObject({ code: 'DRIVER_FAILED' })
  })

  it('notifies for a mid-run approval raised after the sync budget', async () => {
    const pin = hashPin('1234')
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'driver-approval-1',
          summary: 'Edit src/index.ts',
        })
      }, 1200)
      return handle(
        async () => undefined,
        async () => undefined,
      )
    }, true)
    const { manager, dispatcher, events } = setup({
      driver,
      syncBudgetMs: 1000,
      configure: (input) => {
        input['security'] = pin
      },
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe('job.needs_approval')
    expect(events[0]?.message.spokenText).toContain('needs your approval')
    expect(events[0]?.approval).toMatchObject({
      kind: 'midrun',
      summary: 'Edit src/index.ts',
    })
  })

  it('does not notify for an approval answered inside the sync budget', async () => {
    const pin = hashPin('1234')
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'driver-approval-1',
          summary: 'Edit src/index.ts',
        })
      }, 20)
      return handle(
        async () => undefined,
        async () => undefined,
      )
    }, true)
    const { manager, dispatcher, events } = setup({
      driver,
      configure: (input) => {
        input['security'] = pin
      },
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
    })
    await vi.advanceTimersByTimeAsync(20)
    const result = await resultPromise
    expect(result.outcome).toBe('needs_approval')
    await dispatcher.flush()
    expect(events).toHaveLength(0)
  })

  it('keeps the job result when a channel throws', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'Still completed.' })
      }, 1100)
      return handle()
    })
    const config = makeConfig((input) => {
      ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 1000
      ;(input['defaults'] as Record<string, unknown>) = {
        agentId: 'claude',
        securityMode: 'auto',
        jobTimeoutMs: 5000,
      }
      input['outbound'] = { alexa: { enabled: true, mode: 'announce' } }
      input['notifications'] = { enabled: true }
    })
    const store = new SqliteStore(':memory:')
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [
        {
          id: 'broken',
          type: 'webhook',
          send: vi.fn(async () => {
            throw new Error('network down')
          }),
        },
      ],
      store,
    })
    const resolver = new AgentWorkspaceResolver(config, store)
    const manager = new JobManager({
      config,
      store,
      resolver,
      registry: { getDriver: () => driver },
      notifications: dispatcher,
    })
    stores.push(store)
    managers.push(manager)

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(300)
    await dispatcher.flush()
    expect(store.getJob(result.jobId ?? '')?.status).toBe('completed')
  })
})

describe('JobManager notification anti-duplication', () => {
  it('does not notify twice when a confirmed approval delivers the result in-turn', async () => {
    const pinHash = hashPin('1234')
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'driver-approval-1',
          summary: 'Edit src/index.ts',
        })
      }, 1200)
      return handle(
        async () => undefined,
        async () => {
          setTimeout(() => {
            emit({ type: 'completed', rawText: 'Approved and done.' })
          }, 20)
        },
      )
    }, true)
    const { manager, dispatcher, events } = setup({
      driver,
      syncBudgetMs: 1000,
      configure: (input) => {
        input['security'] = pinHash
      },
    })

    const firstPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const first = await firstPromise
    expect(first.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(events[0]?.event).toBe('job.needs_approval')

    const confirmedPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await vi.advanceTimersByTimeAsync(20)
    const confirmed = await confirmedPromise
    expect(confirmed.outcome).toBe('completed')
    await dispatcher.flush()
    expect(events).toHaveLength(1)
  })
})
