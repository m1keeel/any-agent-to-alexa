import { createHmac } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { WebhookChannelConfig } from '../src/config/index.js'
import type { NotificationEvent } from '../src/outbound/contracts.js'
import { WebhookNotificationChannel } from '../src/outbound/webhook-channel.js'

interface CapturedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        }),
    ),
  )
})

async function startServer(
  handler: (request: CapturedRequest, response: ServerResponse) => void,
): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    request.on('end', () => {
      const captured: CapturedRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      }
      requests.push(captured)
      handler(captured, response)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(address.port)}/hook`, requests }
}

function makeEvent(
  overrides: Partial<NotificationEvent> = {},
): NotificationEvent {
  return {
    event: 'job.completed',
    deliveryId: 'del_abc123',
    timestamp: '2026-12-08T17:01:28.000Z',
    locale: 'es-ES',
    job: {
      id: 'job_01',
      userId: 'secret-user',
      deviceId: 'amzn1.ask.device.office',
      status: 'completed',
      agentId: 'claude-code',
      agentDisplayName: 'Claude Code',
      workspaceId: 'backend',
      workspaceDisplayName: 'Backend',
      durationMs: 18420,
    },
    message: {
      title: 'Claude Code completó la tarea',
      spokenText: 'La tarea de Claude Code se completó. Todo pasó.',
      truncated: false,
      rawResult: 'raw model output',
    },
    approval: null,
    error: null,
    ...overrides,
  }
}

function webhookConfig(
  overrides: Partial<WebhookChannelConfig> = {},
): WebhookChannelConfig {
  return {
    id: 'ntfy',
    type: 'webhook',
    enabled: true,
    url: 'http://127.0.0.1:1/hook',
    format: 'json',
    headers: {},
    timeoutMs: 5000,
    maxRetries: 1,
    includeRawResult: false,
    ...overrides,
  }
}

describe('WebhookNotificationChannel', () => {
  it('posts a JSON payload without the user id or raw result by default', async () => {
    const { url, requests } = await startServer((_request, response) => {
      response.writeHead(200).end('ok')
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({ url, secret: 'topsecret' }),
      events: ['job.completed', 'job.failed', 'job.needs_approval'],
    })
    expect(await channel.send(makeEvent())).toEqual({
      channelId: 'ntfy',
      channelType: 'webhook',
      status: 'sent',
    })

    const request = requests[0]!
    expect(request.method).toBe('POST')
    expect(request.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    )
    expect(request.headers['user-agent']).toBe('any-agent-to-alexa/phase3')
    expect(request.headers['x-aata-event']).toBe('job.completed')
    expect(request.headers['x-aata-delivery-id']).toBe('del_abc123')
    const expected = `sha256=${createHmac('sha256', 'topsecret')
      .update(request.body, 'utf8')
      .digest('hex')}`
    expect(request.headers['x-aata-signature-256']).toBe(expected)

    const payload = JSON.parse(request.body) as Record<string, unknown>
    expect(payload).toMatchObject({
      schemaVersion: 1,
      event: 'job.completed',
      deliveryId: 'del_abc123',
      timestamp: '2026-12-08T17:01:28.000Z',
      locale: 'es-ES',
      job: {
        id: 'job_01',
        status: 'completed',
        agentId: 'claude-code',
        workspaceDisplayName: 'Backend',
        durationMs: 18420,
      },
      message: {
        title: 'Claude Code completó la tarea',
        spokenText: 'La tarea de Claude Code se completó. Todo pasó.',
        truncated: false,
      },
      approval: null,
      error: null,
    })
    expect(
      (payload['job'] as Record<string, unknown>)['userId'],
    ).toBeUndefined()
    expect(
      (payload['message'] as Record<string, unknown>)['rawResult'],
    ).toBeUndefined()
  })

  it('includes rawResult only when configured', async () => {
    const { url, requests } = await startServer((_request, response) => {
      response.writeHead(200).end()
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({ url, includeRawResult: true }),
      events: ['job.completed'],
    })
    await channel.send(makeEvent())
    const payload = JSON.parse(requests[0]!.body) as {
      message: Record<string, unknown>
    }
    expect(payload.message['rawResult']).toBe('raw model output')
  })

  it('sends plain text with an ntfy title header', async () => {
    const { url, requests } = await startServer((_request, response) => {
      response.writeHead(200).end()
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({
        url,
        format: 'text',
        headers: { Priority: 'default', 'X-Title': 'spoofed' },
      }),
      events: ['job.completed'],
    })
    await channel.send(makeEvent())
    const request = requests[0]!
    expect(request.body).toBe('La tarea de Claude Code se completó. Todo pasó.')
    expect(request.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(request.headers['x-title']).toBe('Claude Code completó la tarea')
    expect(request.headers['priority']).toBe('default')
  })

  it('retries 5xx responses up to maxRetries', async () => {
    let attempts = 0
    const { url, requests } = await startServer((_request, response) => {
      attempts += 1
      response.writeHead(attempts === 1 ? 503 : 200).end()
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({ url, maxRetries: 1 }),
      events: ['job.completed'],
      sleep: async () => undefined,
    })
    expect(await channel.send(makeEvent())).toMatchObject({ status: 'sent' })
    expect(requests).toHaveLength(2)
  })

  it('retries 429 responses but never 4xx client errors', async () => {
    let throttled = 0
    const throttledServer = await startServer((_request, response) => {
      throttled += 1
      response.writeHead(throttled === 1 ? 429 : 200).end()
    })
    const retryChannel = new WebhookNotificationChannel({
      config: webhookConfig({ url: throttledServer.url, maxRetries: 1 }),
      events: ['job.completed'],
      sleep: async () => undefined,
    })
    expect(await retryChannel.send(makeEvent())).toMatchObject({
      status: 'sent',
    })
    expect(throttledServer.requests).toHaveLength(2)

    const clientError = await startServer((_request, response) => {
      response.writeHead(400).end()
    })
    const noRetry = new WebhookNotificationChannel({
      config: webhookConfig({ url: clientError.url, maxRetries: 2 }),
      events: ['job.completed'],
      sleep: async () => undefined,
    })
    expect(await noRetry.send(makeEvent())).toEqual({
      channelId: 'ntfy',
      channelType: 'webhook',
      status: 'failed',
      reason: 'http_400',
    })
    expect(clientError.requests).toHaveLength(1)
  })

  it('reports network failures after retries', async () => {
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({
        url: 'http://127.0.0.1:1/hook',
        maxRetries: 1,
      }),
      events: ['job.completed'],
      sleep: async () => undefined,
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'failed',
      reason: 'network_error',
    })
  })

  it('aborts a request that exceeds timeoutMs', async () => {
    const { url } = await startServer(() => {
      // Never respond.
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({ url, timeoutMs: 60, maxRetries: 0 }),
      events: ['job.completed'],
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'failed',
      reason: 'timeout',
    })
  })

  it('never lets user headers override the signature', async () => {
    const { url, requests } = await startServer((_request, response) => {
      response.writeHead(200).end()
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({
        url,
        secret: 'topsecret',
        headers: { 'X-AATA-Signature-256': 'sha256=spoofed' },
      }),
      events: ['job.completed'],
    })
    await channel.send(makeEvent())
    expect(requests[0]!.headers['x-aata-signature-256']).not.toBe(
      'sha256=spoofed',
    )
    expect(requests[0]!.headers['x-aata-signature-256']).toMatch(/^sha256=/)
  })

  it('skips events that are not enabled', async () => {
    const { url, requests } = await startServer((_request, response) => {
      response.writeHead(200).end()
    })
    const channel = new WebhookNotificationChannel({
      config: webhookConfig({ url }),
      events: ['job.failed'],
    })
    expect(await channel.send(makeEvent())).toMatchObject({
      status: 'skipped',
      reason: 'event_not_enabled',
    })
    expect(requests).toHaveLength(0)
  })
})
