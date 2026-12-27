import { randomBytes } from 'node:crypto'
import type { NotificationsConfig } from '../config/index.js'
import type { JobRecord, PendingApprovalRecord } from '../contracts/index.js'
import type { SqliteStore } from '../storage/index.js'
import type {
  NotificationChannel,
  NotificationDeliveryResult,
  NotificationEvent,
  NotificationEventType,
} from './contracts.js'
import { buildNotificationMessage } from './echo-channel.js'

export interface NotificationDispatchInput {
  event: NotificationEventType
  job: JobRecord
  locale: string
  agentDisplayName: string
  workspaceDisplayName: string | null
  approval?: PendingApprovalRecord | null
  error?: { code: string; message: string } | null
  resultText?: string | null
  rawResult?: string | null
  progressSummary?: string | null
}

export interface NotificationDispatcherOptions {
  notifications: NotificationsConfig
  channels: readonly NotificationChannel[]
  store?: SqliteStore
  logger?: { warn(message: string): void }
}

export interface NotificationDispatchOptions {
  filterChannel?: (channel: NotificationChannel) => boolean
}

function sanitizeDetail(value: string): string {
  return value
    .replace(/\bbearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|cookie|secret|password)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 300)
}

function durationMs(job: JobRecord): number {
  const start = Date.parse(job.createdAt)
  const end = Date.parse(job.completedAt ?? job.updatedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 0
  }
  return Math.max(0, end - start)
}

/**
 * Fan-out for asynchronous job lifecycle events. Dispatch is intentionally
 * fire-and-forget: channel errors are captured, audited and never propagated
 * into `JobManager` or the Alexa request.
 */
export class NotificationDispatcher {
  private readonly notifications: NotificationsConfig
  private readonly channels: readonly NotificationChannel[]
  private readonly store: SqliteStore | undefined
  private readonly logger: { warn(message: string): void } | undefined
  private readonly pending = new Set<Promise<NotificationDeliveryResult[]>>()

  constructor(options: NotificationDispatcherOptions) {
    this.notifications = options.notifications
    this.channels = options.channels
    this.store = options.store
    this.logger = options.logger
  }

  get enabled(): boolean {
    return this.notifications.enabled && this.channels.length > 0
  }

  hasSubscriber(event: NotificationEventType): boolean {
    if (!this.enabled) {
      return false
    }
    return this.channels.some((channel) =>
      (channel.events ?? this.notifications.events).includes(event),
    )
  }

  notify(
    input: NotificationDispatchInput,
    options?: NotificationDispatchOptions,
  ): void {
    if (!this.enabled) {
      return
    }
    const event = this.buildEvent(input)
    this.notifyEvent(event, options)
  }

  notifyEvent(
    event: NotificationEvent,
    options?: NotificationDispatchOptions,
  ): void {
    if (!this.enabled) {
      return
    }
    const delivery = this.dispatch(event, options)
    this.pending.add(delivery)
    void delivery
      .catch(() => undefined)
      .finally(() => {
        this.pending.delete(delivery)
      })
  }

  hasActiveVoiceConflict(deviceId: string | null): boolean {
    if (!this.enabled) {
      return false
    }
    return this.channels.some(
      (channel) => channel.targetsActiveVoiceDevice?.(deviceId) === true,
    )
  }

  /** Waits for in-flight fire-and-forget deliveries (tests and shutdown). */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
  }

  buildEvent(input: NotificationDispatchInput): NotificationEvent {
    const message = buildNotificationMessage({
      event: input.event,
      locale: input.locale,
      agentDisplayName: input.agentDisplayName,
      resultText: input.resultText ?? null,
      errorMessage: input.error?.message ?? null,
      progressSummary: input.progressSummary ?? null,
      maxSpokenChars: this.notifications.maxSpokenChars,
      includeResultText: this.notifications.includeResultText,
    })
    return {
      event: input.event,
      deliveryId: `del_${randomBytes(8).toString('hex')}`,
      timestamp: new Date().toISOString(),
      locale: input.locale,
      job: {
        id: input.job.id,
        userId: input.job.userId,
        deviceId: input.job.deviceId,
        status: input.job.status,
        agentId: input.job.agentId,
        agentDisplayName: input.agentDisplayName,
        workspaceId: input.job.workspaceId,
        workspaceDisplayName: input.workspaceDisplayName,
        durationMs: durationMs(input.job),
      },
      message: {
        title: message.title,
        spokenText: message.spokenText,
        truncated: message.truncated,
        ...(input.rawResult !== undefined && input.rawResult !== null
          ? { rawResult: input.rawResult }
          : {}),
      },
      approval:
        input.approval !== undefined && input.approval !== null
          ? {
              id: input.approval.id,
              kind: input.approval.kind,
              summary: input.approval.summary,
              expiresAt: input.approval.expiresAt,
            }
          : null,
      error: input.error ?? null,
    }
  }

  async dispatch(
    event: NotificationEvent,
    options?: NotificationDispatchOptions,
  ): Promise<NotificationDeliveryResult[]> {
    if (!this.enabled) {
      return []
    }

    const channels =
      options?.filterChannel === undefined
        ? this.channels
        : this.channels.filter(options.filterChannel)

    // Channels resolve their own event lists so a per-channel override can
    // subscribe to events outside the global notifications.events list.
    const results = await Promise.all(
      channels.map(async (channel): Promise<NotificationDeliveryResult> => {
        try {
          return await channel.send(event)
        } catch (error) {
          return {
            channelId: channel.id,
            channelType: channel.type,
            status: 'failed',
            reason: sanitizeDetail((error as Error).message),
          }
        }
      }),
    )

    for (const result of results) {
      this.audit(event, result)
      if (result.status === 'failed') {
        this.logger?.warn(
          `[${result.channelId}] ${event.event} ${result.status}: ${result.reason ?? 'unknown'}`,
        )
      }
    }
    return results
  }

  private audit(
    event: NotificationEvent,
    result: NotificationDeliveryResult,
  ): void {
    if (this.store === undefined) {
      return
    }
    const detail = sanitizeDetail(
      `${result.channelId}:${event.event}:${result.status}${
        result.reason !== undefined ? `:${result.reason}` : ''
      }`,
    )
    try {
      this.store.insertAuditLog({
        userId: event.job.userId,
        intentName: 'NotificationDispatcher',
        agentId: event.job.agentId,
        workspaceId: event.job.workspaceId,
        jobId: event.job.id,
        action: 'notification.dispatch',
        outcome: result.status,
        detail,
      })
    } catch (error) {
      this.logger?.warn(
        `[${result.channelId}] notification audit failed: ${sanitizeDetail(
          (error as Error).message,
        )}`,
      )
    }
  }
}
