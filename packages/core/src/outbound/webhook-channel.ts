import { createHmac } from 'node:crypto'
import type { WebhookChannelConfig } from '../config/index.js'
import type {
  NotificationChannel,
  NotificationDeliveryResult,
  NotificationEvent,
  NotificationEventType,
} from './contracts.js'

export interface WebhookNotificationChannelOptions {
  config: WebhookChannelConfig
  events: readonly NotificationEventType[]
  logger?: { warn(message: string): void }
  /** Injectable for offline tests. */
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  backoffMs?: number
}

function normalize(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

function buildPayload(
  event: NotificationEvent,
  includeRawResult: boolean,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    event: event.event,
    deliveryId: event.deliveryId,
    timestamp: event.timestamp,
    locale: event.locale,
    job: {
      id: event.job.id,
      status: event.job.status,
      agentId: event.job.agentId,
      agentDisplayName: event.job.agentDisplayName,
      workspaceId: event.job.workspaceId,
      workspaceDisplayName: event.job.workspaceDisplayName,
      durationMs: event.job.durationMs,
    },
    message: {
      title: event.message.title,
      spokenText: event.message.spokenText,
      truncated: event.message.truncated,
      ...(includeRawResult && event.message.rawResult !== undefined
        ? { rawResult: event.message.rawResult }
        : {}),
    },
    approval: event.approval,
    error: event.error,
  }
}

/**
 * Generic HTTP webhook channel. Supports structured JSON payloads and plain
 * text (ntfy-compatible) with optional HMAC-SHA256 signing.
 */
export class WebhookNotificationChannel implements NotificationChannel {
  readonly id: string
  readonly type = 'webhook' as const
  private readonly config: WebhookChannelConfig
  private readonly events: readonly NotificationEventType[]
  private readonly logger: { warn(message: string): void } | undefined
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly backoffMs: number

  constructor(options: WebhookNotificationChannelOptions) {
    this.config = options.config
    this.id = options.config.id
    this.events = options.events
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    this.backoffMs = options.backoffMs ?? 500
  }

  async send(event: NotificationEvent): Promise<NotificationDeliveryResult> {
    if (!this.events.includes(event.event)) {
      return this.result('skipped', 'event_not_enabled')
    }

    const body =
      this.config.format === 'text'
        ? event.message.spokenText
        : JSON.stringify(buildPayload(event, this.config.includeRawResult))
    const headers = this.buildHeaders(event, body)

    let lastReason = 'network_error'
    const attempts = this.config.maxRetries + 1
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        await this.sleep(this.backoffMs)
      }
      try {
        const response = await this.fetchImpl(this.config.url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.config.timeoutMs),
        })
        if (response.ok) {
          return this.result('sent')
        }
        lastReason = `http_${String(response.status)}`
        if (!isRetryableStatus(response.status)) {
          return this.result('failed', lastReason)
        }
      } catch (error) {
        const name = (error as Error).name
        lastReason = name === 'TimeoutError' ? 'timeout' : 'network_error'
      }
    }

    this.logger?.warn(
      `[${this.id}] ${event.event} delivery failed: ${lastReason}`,
    )
    return this.result('failed', lastReason)
  }

  private buildHeaders(
    event: NotificationEvent,
    body: string,
  ): Record<string, string> {
    const required = new Set([
      'content-type',
      'user-agent',
      'x-aata-event',
      'x-aata-delivery-id',
      'x-aata-signature-256',
      'x-title',
    ])
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.config.headers)) {
      if (!required.has(key.toLowerCase())) {
        headers[key] = value
      }
    }
    headers['Content-Type'] =
      this.config.format === 'text'
        ? 'text/plain; charset=utf-8'
        : 'application/json; charset=utf-8'
    headers['User-Agent'] = 'any-agent-to-alexa/phase3'
    headers['X-AATA-Event'] = event.event
    headers['X-AATA-Delivery-Id'] = event.deliveryId
    if (this.config.format === 'text') {
      headers['X-Title'] = normalize(event.message.title)
    }
    if (this.config.secret !== undefined) {
      const signature = createHmac('sha256', this.config.secret)
        .update(body, 'utf8')
        .digest('hex')
      headers['X-AATA-Signature-256'] = `sha256=${signature}`
    }
    return headers
  }

  private result(
    status: NotificationDeliveryResult['status'],
    reason?: string,
  ): NotificationDeliveryResult {
    return {
      channelId: this.id,
      channelType: this.type,
      status,
      ...(reason !== undefined ? { reason } : {}),
    }
  }
}
