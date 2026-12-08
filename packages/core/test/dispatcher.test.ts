import { describe, expect, it, vi } from 'vitest'
import type { JobRecord, PendingApprovalRecord } from '../src/index.js'
import {
  NotificationDispatcher,
  type NotificationChannel,
  type NotificationEvent,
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
  overrides: Partial<NotificationChannel> = {},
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

  it('does nothing when notifications are disabled or the event is filtered', async () => {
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

    const filtered = notificationConfig((input) => {
      input['notifications'] = { enabled: true, events: ['job.failed'] }
    })
    const filteredDispatcher = new NotificationDispatcher({
      notifications: filtered.notifications,
      channels: [channel],
    })
    filteredDispatcher.notify({
      event: 'job.completed',
      job: makeJob(),
      locale: 'en-US',
      agentDisplayName: 'Claude',
      workspaceDisplayName: null,
      resultText: 'Done',
    })
    await filteredDispatcher.flush()
    expect(channel.send).not.toHaveBeenCalled()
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

  it('does not audit skipped global events', async () => {
    const config = notificationConfig((input) => {
      input['notifications'] = { enabled: true, events: ['job.completed'] }
    })
    const store = new SqliteStore(':memory:')
    const channel = fakeChannel()
    const dispatcher = new NotificationDispatcher({
      notifications: config.notifications,
      channels: [channel],
      store,
    })
    await dispatcher.dispatch({
      event: 'job.failed',
      deliveryId: 'del_x',
      timestamp: '2026-12-08T17:00:00.000Z',
      locale: 'en-US',
      job: {
        id: 'job-1',
        userId: 'user-1',
        deviceId: null,
        status: 'failed',
        agentId: 'claude',
        agentDisplayName: 'Claude',
        workspaceId: null,
        workspaceDisplayName: null,
        durationMs: 1,
      },
      message: {
        title: 'title',
        spokenText: 'text',
        truncated: false,
      },
      approval: null,
      error: null,
    })
    expect(channel.send).not.toHaveBeenCalled()
    expect(store.listAuditLogs()).toHaveLength(0)
    store.close()
  })
})
