import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  EchoNotificationChannel,
  JobManager,
  NotificationDispatcher,
  PolicyEngine,
  SqliteStore,
  VOICE_POLL_GRACE_MS,
  VoiceFormatter,
  hashPin,
  type AgentDriver,
  type AlexaOutboundProvider,
  type BridgeConfig,
  type EchoSpeakOptions,
  type NormalizedEvent,
  type NotificationChannel,
  type NotificationEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

function trackPinVerification(): () => Promise<boolean> {
  const original = PolicyEngine.prototype.verifyUserPin
  let last: Promise<boolean> | undefined
  vi.spyOn(PolicyEngine.prototype, 'verifyUserPin').mockImplementation(
    function (this: PolicyEngine, pin: string) {
      last = original.call(this, pin)
      return last
    },
  )
  return () => {
    if (last === undefined) {
      throw new Error('verifyUserPin was not called')
    }
    return last
  }
}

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

function setupWithChannels(options: {
  driver: AgentDriver
  channels: (config: BridgeConfig, store: SqliteStore) => NotificationChannel[]
  syncBudgetMs?: number
  jobTimeoutMs?: number
  voiceFormatter?: VoiceFormatter
  configure?: (input: Record<string, unknown>) => void
}): {
  manager: JobManager
  store: SqliteStore
  config: BridgeConfig
  dispatcher: NotificationDispatcher
} {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: 'auto',
      jobTimeoutMs: options.jobTimeoutMs ?? 5000,
    }
    input['outbound'] = {
      alexa: { enabled: true, mode: 'speak', defaultDevice: 'Office' },
    }
    input['notifications'] = {
      enabled: true,
      events: ['job.completed', 'job.failed', 'job.needs_approval'],
    }
    options.configure?.(input)
  })
  const store = new SqliteStore(':memory:')
  const dispatcher = new NotificationDispatcher({
    notifications: config.notifications,
    channels: options.channels(config, store),
    store,
  })
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: { getDriver: () => options.driver },
    notifications: dispatcher,
    ...(options.voiceFormatter !== undefined
      ? { voiceFormatter: options.voiceFormatter }
      : {}),
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config, dispatcher }
}

function fakeEchoProvider(): AlexaOutboundProvider & {
  speak: ReturnType<typeof vi.fn>
} {
  const speak = vi.fn(async (_options: EchoSpeakOptions): Promise<void> => {
    await Promise.resolve()
  })
  return {
    kind: 'fake',
    healthcheck: async () => ({ ok: true }),
    listDevices: async () => [],
    speak,
    command: async () => undefined,
    ask: async () => ({ responseText: '' }),
  }
}

function webhookChannel(events: NotificationEvent[]): NotificationChannel {
  return {
    id: 'webhook',
    type: 'webhook',
    send: async (event) => {
      events.push(event)
      return { channelId: 'webhook', channelType: 'webhook', status: 'sent' }
    },
  }
}

function echoChannel(
  config: BridgeConfig,
  provider: AlexaOutboundProvider,
  options: { id?: string; defaultDevice?: string } = {},
): EchoNotificationChannel {
  return new EchoNotificationChannel({
    provider,
    outbound: config.outbound.alexa,
    notifications: config.notifications,
    channel: {
      id: options.id ?? 'echo',
      type: 'alexa-echo',
      enabled: true,
      ...(options.defaultDevice !== undefined
        ? { defaultDevice: options.defaultDevice }
        : {}),
    },
  })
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

describe('JobManager active-voice notification deferral', () => {
  function backgroundCompleteDriver(delayMs = 1100): {
    driver: AgentDriver
  } {
    return {
      driver: fakeDriver(async (_input, emit) => {
        setTimeout(() => {
          emit({ type: 'completed', rawText: 'Background answer.' })
        }, delayMs)
        return handle()
      }),
    }
  }

  function deferredApprovalSetup(): {
    manager: JobManager
    store: SqliteStore
    dispatcher: NotificationDispatcher
    echoProvider: AlexaOutboundProvider & {
      speak: ReturnType<typeof vi.fn>
    }
  } {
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
    const echoProvider = fakeEchoProvider()
    const { manager, store, dispatcher } = setupWithChannels({
      driver,
      jobTimeoutMs: 60_000,
      configure: (input) => {
        input['security'] = hashPin('1234')
      },
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    return { manager, store, dispatcher, echoProvider }
  }

  it('suppresses conflicting Echo notifications and cancels them when the voice reads the result', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const webhookEvents: NotificationEvent[] = []
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [
        webhookChannel(webhookEvents),
        echoChannel(config, echoProvider),
      ],
    })

    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()

    expect(webhookEvents).toHaveLength(1)
    expect(webhookEvents[0]?.event).toBe('job.completed')
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const status = await manager.waitForStatus({
      userId: 'u1',
      locale: 'en-US',
      ...(ask.jobId !== undefined ? { jobId: ask.jobId } : {}),
    })
    expect(status.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('cancels a deferred Echo notification when getResult delivers the result', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const result = await manager.getResult('u1', 'en-US', ask.jobId)
    expect(result.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('flushes deferred Echo notifications on matching session end only', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-kitchen')
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-office')
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
    expect(echoProvider.speak).toHaveBeenCalledWith(
      expect.objectContaining({
        device: 'Office',
        text: expect.stringContaining('Claude Code finished your task'),
      }),
    )

    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('dispatches immediately when the session ends before completion within the grace window', async () => {
    const { driver } = backgroundCompleteDriver(1300)
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')

    await manager.endVoiceSession('u1', 'device-office')
    await vi.advanceTimersByTimeAsync(300)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('dispatches immediately when the session ends while completion formatting is in flight', async () => {
    const { driver } = backgroundCompleteDriver(1100)
    const echoProvider = fakeEchoProvider()
    let resolveFetch: ((response: Response) => void) | undefined
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    ) as unknown as typeof fetch
    const formatter = new VoiceFormatter({
      llmSummarizer: {
        enabled: true,
        baseUrl: 'https://llm.example/v1',
        apiKey: 'test-key',
        apiKeyEnv: 'OPENAI_API_KEY',
        model: 'voice-model',
        timeoutMs: 4000,
        minCharsForLlm: 1,
      },
      fetchImpl,
    })
    const { manager, dispatcher } = setupWithChannels({
      driver,
      voiceFormatter: formatter,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(100)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(resolveFetch).toBeDefined()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-office')
    resolveFetch!(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Formatted summary.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    await vi.advanceTimersByTimeAsync(0)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
    expect(echoProvider.speak).toHaveBeenCalledWith(
      expect.objectContaining({
        device: 'Office',
        text: expect.stringContaining('Claude Code finished your task'),
      }),
    )
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('fires a deferred Echo notification after the voice poll grace expires', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('notifies immediately when the job completes after detaching with No', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    await manager.detachFromVoice('u1', ask.jobId)
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('flushes an already deferred notification immediately on detach', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.detachFromVoice('u1', ask.jobId)
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('defers failed job notifications while voice is active and flushes on session end', async () => {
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
    const echoProvider = fakeEchoProvider()
    const webhookEvents: NotificationEvent[] = []
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [
        webhookChannel(webhookEvents),
        echoChannel(config, echoProvider),
      ],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(webhookEvents[0]?.event).toBe('job.failed')
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-office')
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('defers needs-approval notifications while voice is active and flushes on session end', async () => {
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
    const echoProvider = fakeEchoProvider()
    const webhookEvents: NotificationEvent[] = []
    const { manager, dispatcher } = setupWithChannels({
      driver,
      configure: (input) => {
        input['security'] = hashPin('1234')
      },
      channels: (config) => [
        webhookChannel(webhookEvents),
        echoChannel(config, echoProvider),
      ],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(webhookEvents[0]?.event).toBe('job.needs_approval')
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-office')
    await dispatcher.flush()
    expect(echoProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('cancels a deferred needs-approval notification when confirmPin resolves it', async () => {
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
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      configure: (input) => {
        input['security'] = hashPin('1234')
      },
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const lastVerify = trackPinVerification()
    const confirmPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await lastVerify()
    await vi.advanceTimersByTimeAsync(20)
    const confirmed = await confirmPromise
    expect(confirmed.outcome).toBe('completed')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('cancels a deferred needs-approval notification when the job is cancelled', async () => {
    const { manager, dispatcher, echoProvider } = deferredApprovalSetup()
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const cancelled = await manager.cancel('u1', 'en-US')
    expect(cancelled.cancelled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    await manager.endVoiceSession('u1', 'device-office')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('cancels a deferred needs-approval notification when an admin rejects the approval', async () => {
    const { manager, store, dispatcher, echoProvider } = deferredApprovalSetup()
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const approval = store.findLatestPendingApprovalForUser('u1')
    expect(approval).not.toBeNull()
    const resolved = await manager.resolveApproval(approval!.id, false)
    expect(resolved.resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    await manager.endVoiceSession('u1', 'device-office')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('cancels a deferred needs-approval notification when an admin approves the approval', async () => {
    const { manager, store, dispatcher, echoProvider } = deferredApprovalSetup()
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the file',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(200)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    const approval = store.findLatestPendingApprovalForUser('u1')
    expect(approval).not.toBeNull()
    const resolvePromise = manager.resolveApproval(approval!.id, true)
    await vi.advanceTimersByTimeAsync(60)
    const resolved = await resolvePromise
    expect(resolved.resolved).toBe(true)

    await manager.endVoiceSession('u1', 'device-office')
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
  })

  it('dispatches immediately to non-conflicting Echo channels while deferring the active device', async () => {
    const { driver } = backgroundCompleteDriver()
    const officeProvider = fakeEchoProvider()
    const kitchenProvider = fakeEchoProvider()
    const webhookEvents: NotificationEvent[] = []
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [
        webhookChannel(webhookEvents),
        echoChannel(config, officeProvider, {
          id: 'echo-office',
          defaultDevice: 'Office',
        }),
        echoChannel(config, kitchenProvider, {
          id: 'echo-kitchen',
          defaultDevice: 'Kitchen',
        }),
      ],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(webhookEvents).toHaveLength(1)
    expect(kitchenProvider.speak).toHaveBeenCalledTimes(1)
    expect(officeProvider.speak).not.toHaveBeenCalled()

    await manager.endVoiceSession('u1', 'device-office')
    await dispatcher.flush()
    expect(officeProvider.speak).toHaveBeenCalledTimes(1)
    expect(kitchenProvider.speak).toHaveBeenCalledTimes(1)
  })

  it('clears deferred timers on shutdown without firing stale notifications', async () => {
    const { driver } = backgroundCompleteDriver()
    const echoProvider = fakeEchoProvider()
    const { manager, dispatcher } = setupWithChannels({
      driver,
      channels: (config) => [echoChannel(config, echoProvider)],
    })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
      deviceId: 'device-office',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await askPromise
    await vi.advanceTimersByTimeAsync(100)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()

    await manager.shutdown()
    await vi.advanceTimersByTimeAsync(VOICE_POLL_GRACE_MS + 1000)
    await dispatcher.flush()
    expect(echoProvider.speak).not.toHaveBeenCalled()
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

    const lastVerify = trackPinVerification()
    const confirmedPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await lastVerify()
    await vi.advanceTimersByTimeAsync(20)
    const confirmed = await confirmedPromise
    expect(confirmed.outcome).toBe('completed')
    await dispatcher.flush()
    expect(events).toHaveLength(1)
  })
})
