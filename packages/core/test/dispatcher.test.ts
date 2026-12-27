import { describe, expect, it, vi } from 'vitest'
import type { JobRecord, PendingApprovalRecord } from '../src/index.js'
import {
  NotificationDispatcher,
  type NotificationChannel,
  type NotificationEvent,
  type NotificationEventType,
} from '../src/outbound/index.js'
import { parseConfig, SqliteStore } from '../src/index.js'
import { baseConfigInput } from './helpers.js'

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    userId: 'user-1',
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
    deviceId: 'amzn1.ask.device.office',
    locale: 'en-US',
    prompt: 'hello',
    securityMode: 'read-only',
    status: 'completed',
    progressSummary: null,
    lastToolName: null,
    toolCallCount: 0,
    rawResult: 'All tests passed.',
    spokenResult: 'All tests passed.',
    errorCode: null,
    errorMessage: null,
    createdAt: '2026-12-08T17:00:00.000Z',
    updatedAt: '2026-12-08T17:00:01.000Z',
    completedAt: '2026-12-08T17:00:01.000Z',
    ...overrides,
  }
}

function notificationConfig(
  mutate?: (input: Record<string, unknown>) => void,
): ReturnType<typeof parseConfig> {
  const input = baseConfigInput()
  input['outbound'] = { alexa: { enabled: true, mode: 'announce' } }
  input['notifications'] = { enabled: true }
  mutate?.(input)
  return parseConfig(input, {})
}

function fakeChannel(
  overrides: Partial<Omit<NotificationChannel, 'send'>> = {},
): NotificationChannel & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(
    async (): Promise<{
      channelId: string
      channelType: 'alexa-echo' | 'webhook'
      status: 'sent' | 'skipped' | 'failed'
      reason?: string
    }> => ({
      channelId: 'fake',
      channelType: 'webhook',
      status: 'sent',
    }),
  )
  return {
    id: 'fake',
    type: 'webhook',
    send,
    ...overrides,
  }
}

interface FilteringChannel {
  channel: NotificationChannel
  send: ReturnType<typeof vi.fn>
  delivered: NotificationEvent[]
}

function filteringChannel(
  id: string,
  events: readonly NotificationEventType[],
): FilteringChannel {
  const delivered: NotificationEvent[] = []
  const send = vi.fn(async (event: NotificationEvent) => {
    if (!events.includes(event.event)) {
      return {
        channelId: id,
        channelType: 'webhook' as const,
        status: 'skipped' as const,
        reason: 'event_not_enabled',
      }
    }
    delivered.push(event)
    return {
      channelId: id,
      channelType: 'webhook' as const,
      status: 'sent' as const,
    }
  })
  return {
    channel: { id, type: 'webhook', events, send },
    send,
    delivered,
  }
}

describe('NotificationDispatcher', () => {
  it('builds a localized completed event with duration and raw result', async () => {
    const config = notificationConfig()
    const channel = fakeChannel()
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel],
    })
    dispatcher.notify({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'All tests passed.',
      rawResult: 'All tests passed.',
    })
    await dispatcher.flush()

    const event = channel.send.mock.calls[0]?.[0] as NotificationEvent
    expect(event.event).toBe('job.completed')
    expect(event.deliveryId).toMatch(/^del_[0-9a-f]{16}$/)
    expect(event.job.durationMs).toBe(1000)
    expect(event.job.deviceId).toBe('amzn1.ask.device.office')
    expect(event.message).toMatchObject({
      title: 'Claude finished the task',
      spokenText: 'Claude finished your task. All tests passed.',
      truncated: false,
      rawResult: 'All tests passed.',
    })
    expect(event.approval).toBeNull()
    expect(event.error).toBeNull()
  })

  it('builds failed and needs-approval events', async () => {
    const config = notificationConfig()
    const channel = fakeChannel()
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel],
    })
    const approval: PendingApprovalRecord = {
      id: 'approval-1',
      jobId: 'job-1',
      userId: 'user-1',
      agentId: 'claude',
      workspaceId: null,
      kind: 'midrun',
      driverApprovalId: 'driver-1',
      summary: 'Edit src/index.ts',
      status: 'pending',
      expiresAt: '2026-12-08T17:05:00.000Z',
      createdAt: '2026-12-08T17:00:00.000Z',
      resolvedAt: null,
    }
    dispatcher.notify({
      event: 'job.needs_approval',
      job: makeJob({ status: 'needs_approval' }),
      locale: 'es-ES',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      approval,
    })
    dispatcher.notify({
      event: 'job.failed',
      job: makeJob({
        status: 'failed',
        errorCode: 'JOB_TIMEOUT',
        errorMessage: 'Job exceeded timeout',
      }),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      error: { code: 'JOB_TIMEOUT', message: 'Job exceeded timeout' },
    })
    await dispatcher.flush()

    const first = channel.send.mock.calls[0]?.[0] as NotificationEvent
    expect(first.message.spokenText).toContain('necesita tu aprobación')
    expect(first.approval).toMatchObject({
      id: 'approval-1',
      kind: 'midrun',
      summary: 'Edit src/index.ts',
    })
    const second = channel.send.mock.calls[1]?.[0] as NotificationEvent
    expect(second.message.title).toBe('Claude failed the task')
    expect(second.error).toEqual({
      code: 'JOB_TIMEOUT',
      message: 'Job exceeded timeout',
    })
  })

  it('does nothing when notifications are disabled', async () => {
    const disabled = notificationConfig((input) => {
      input['notifications'] = { enabled: false }
    })
    const channel = fakeChannel()
    const disabledDispatcher = new NotificationDispatcher({
      notifications: disabled.notifications,
      channels: [channel],
    })
    disabledDispatcher.notify({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done',
    })
    await disabledDispatcher.flush()
    expect(channel.send).not.toHaveBeenCalled()
  })

  it('lets a channel override subscribe outside the global event list', async () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: true, events: ['job.completed'] }
    })
    const override = filteringChannel('override', ['job.failed'])
    const plain = filteringChannel('plain', config.notifications.events)
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [override.channel, plain.channel],
    })

    dispatcher.notify({
      event: 'job.failed',
      job: makeJob({ status: 'failed' }),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      error: { code: 'DRIVER_FAILED', message: 'boom' },
    })
    await dispatcher.flush()

    expect(override.delivered.map((event) => event.event)).toEqual([
      'job.failed',
    ])
    expect(plain.delivered).toEqual([])
  })

  it('delivers a global event to channels without an override', async () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: true, events: ['job.completed'] }
    })
    const channel = filteringChannel('plain', config.notifications.events)
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel.channel],
    })

    dispatcher.notify({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done.',
    })
    await dispatcher.flush()

    expect(channel.delivered.map((event) => event.event)).toEqual([
      'job.completed',
    ])
  })

  it('reports whether any channel subscribes to an event', () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: true, events: ['job.completed'] }
    })
    const plain = filteringChannel('plain', config.notifications.events)
    const override = filteringChannel('override', ['job.progress'])
    const withoutSubscriber = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [plain.channel],
    })
    expect(withoutSubscriber.hasSubscriber('job.progress')).toBe(false)
    expect(withoutSubscriber.hasSubscriber('job.completed')).toBe(true)

    const withOverride = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [plain.channel, override.channel],
    })
    expect(withOverride.hasSubscriber('job.progress')).toBe(true)

    const disabled = new NotificationDispatcher({
      notifications: {
        ...config.notifications,
        enabled: false,
      },
      channels: [override.channel],
    })
    expect(disabled.hasSubscriber('job.progress')).toBe(false)
  })

  it('records one audit row per channel and isolates channel failures', async () => {
    const config = notificationConfig()
    const store = new SqliteStore(':memory:')
    const failing: NotificationChannel = {
      id: 'broken',
      type: 'webhook',
      send: async () => {
        throw new Error('socket hang up token=secret-value')
      },
    }
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [fakeChannel(), failing],
      store,
    })
    dispatcher.notify({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done.',
    })
    await dispatcher.flush()

    const logs = store.listAuditLogs()
    expect(logs).toHaveLength(2)
    expect(logs.map((log) => log['action'])).toEqual([
      'notification.dispatch',
      'notification.dispatch',
    ])
    const outcomes = logs.map((log) => log['outcome']).sort()
    expect(outcomes).toEqual(['failed', 'sent'])
    const failed = logs.find((log) => log['outcome'] === 'failed')
    expect(String(failed?.['detail'])).toContain('token=[redacted]')
    expect(String(failed?.['detail'])).not.toContain('secret-value')
    store.close()
  })

  it('does not dispatch when notifications are disabled', async () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: false }
    })
    const store = new SqliteStore(':memory:')
    const channel = filteringChannel('plain', ['job.completed'])
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel.channel],
      store,
    })
    const event = dispatcher.buildEvent({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done.',
    })
    expect(await dispatcher.dispatch(event)).toEqual([])
    expect(channel.send).not.toHaveBeenCalled()
    expect(store.listAuditLogs()).toHaveLength(0)
    store.close()
  })

  it('filters channels per dispatch and reports active voice conflicts', async () => {
    const config = notificationConfig()
    const conflicting = filteringChannel('echo-office', ['job.completed'])
    conflicting.channel.targetsActiveVoiceDevice = () => true
    const otherDevice = filteringChannel('echo-kitchen', ['job.completed'])
    otherDevice.channel.targetsActiveVoiceDevice = () => false
    const webhook = filteringChannel('webhook', ['job.completed'])
    const store = new SqliteStore(':memory:')
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [webhook.channel, conflicting.channel, otherDevice.channel],
      store,
    })
    expect(dispatcher.hasActiveVoiceConflict('device-office')).toBe(true)

    dispatcher.notify(
      {
        event: 'job.completed',
        job: makeJob(),
        locale: 'en-US',
        agentDisplayName: 'Claude',
        workspaceDisplayName: null,
        resultText: 'Done.',
      },
      {
        filterChannel: (channel) =>
          channel.targetsActiveVoiceDevice?.('device-office') !== true,
      },
    )
    await dispatcher.flush()
    expect(webhook.delivered).toHaveLength(1)
    expect(otherDevice.delivered).toHaveLength(1)
    expect(conflicting.delivered).toHaveLength(0)

    const noopDispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [webhook.channel],
    })
    expect(noopDispatcher.hasActiveVoiceConflict('device-office')).toBe(false)
    store.close()
  })

  it('dispatches a prebuilt event through selected channels', async () => {
    const config = notificationConfig()
    const conflicting = filteringChannel('echo-office', ['job.completed'])
    const webhook = filteringChannel('webhook', ['job.completed'])
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [webhook.channel, conflicting.channel],
    })
    const event = dispatcher.buildEvent({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done.',
    })
    dispatcher.notifyEvent(event, {
      filterChannel: (channel) => channel.id === 'echo-office',
    })
    await dispatcher.flush()
    expect(webhook.delivered).toHaveLength(0)
    expect(conflicting.delivered).toHaveLength(1)
    expect(conflicting.delivered[0]?.deliveryId).toBe(event.deliveryId)
  })

  it('does not report a voice conflict when notifications are disabled', () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: false }
    })
    const echo = filteringChannel('echo-office', ['job.completed'])
    echo.channel.targetsActiveVoiceDevice = () => true
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [echo.channel],
    })
    expect(dispatcher.hasActiveVoiceConflict('device-office')).toBe(false)
  })

  it('continues dispatching and logging when audit writes fail', async () => {
    const config = notificationConfig()
    const logs: string[] = []
    const store = {
      insertAuditLog: () => {
        throw new Error('database closed token=secret-value')
      },
    } as unknown as SqliteStore
    const failing: NotificationChannel = {
      id: 'broken',
      type: 'webhook',
      send: async () => {
        throw new Error('socket hang up token=secret-value')
      },
    }
    const healthy = filteringChannel('healthy', config.notifications.events)
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [failing, healthy.channel],
      store,
      logger: { warn: (message) => logs.push(message) },
    })
    const event = dispatcher.buildEvent({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done.',
    })

    const results = await dispatcher.dispatch(event)

    expect(results.map((result) => result.status)).toEqual(['failed', 'sent'])
    expect(healthy.delivered).toHaveLength(1)
    expect(
      logs.filter((message) => message.includes('notification audit failed')),
    ).toHaveLength(2)
    expect(
      logs.some(
        (message) => message.includes('[broken]') && message.includes('failed'),
      ),
    ).toBe(true)
    expect(logs.join(' ')).not.toContain('secret-value')
    expect(logs.join(' ')).toContain('token=[redacted]')
  })
})
