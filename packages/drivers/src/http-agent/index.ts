import { z } from 'zod'
import {
  type AgentCapabilities,
  type AgentDriver,
  type HealthcheckResult,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '@any-agent-alexa/core'
import { getJsonPath } from '../shared/index.js'

export const HttpAgentConfigSchema = z.object({
  baseUrl: z.url(),
  /**
   * Protocol mode:
   * - "webhook": POST requestPath -> immediate JSON response
   * - "runs": POST runsPath -> poll GET runsPath/:id -> cancel POST runsPath/:id/cancel
   * - "openai-chat": POST /v1/chat/completions (OpenAI-compatible, e.g. OpenClaw / LiteLLM)
   */
  mode: z.enum(['webhook', 'runs', 'openai-chat']).default('webhook'),
  requestPath: z.string().min(1).default('/v1/ask'),
  runsPath: z.string().min(1).default('/v1/runs'),
  healthPath: z.string().min(1).default('/health'),
  bearerToken: z.string().min(1).optional(),
  bearerTokenEnv: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  model: z.string().min(1).optional(),
  pollIntervalMs: z.number().int().min(50).max(10000).default(750),
  requestTimeoutMs: z.number().int().min(500).max(600000).default(120000),
  /** Dot-paths for custom JSON responses in webhook/runs modes. */
  resultJsonPath: z.string().min(1).default('result'),
  sessionIdJsonPath: z.string().min(1).default('sessionId'),
})

export type HttpAgentConfig = z.infer<typeof HttpAgentConfigSchema>

type JsonRecord = Record<string, unknown>

export interface HttpAgentDriverOptions {
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${base}${suffix}`
}

const NETWORK_ERROR_CODE_PATTERN =
  /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPERM|EACCES|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/

function errorCodeOf(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (
    current !== null &&
    typeof current === 'object' &&
    !seen.has(current)
  ) {
    seen.add(current)
    const record = current as {
      code?: unknown
      message?: unknown
      cause?: unknown
    }
    if (typeof record.code === 'string' && record.code !== '') {
      const match = NETWORK_ERROR_CODE_PATTERN.exec(record.code)
      if (match?.[1] !== undefined) {
        return match[1]
      }
    }
    if (typeof record.message === 'string') {
      const match = NETWORK_ERROR_CODE_PATTERN.exec(record.message)
      if (match?.[1] !== undefined) {
        return match[1]
      }
    }
    current = record.cause
  }
  return undefined
}

function isTimeoutError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (
    current !== null &&
    typeof current === 'object' &&
    !seen.has(current)
  ) {
    seen.add(current)
    const record = current as {
      name?: unknown
      message?: unknown
      cause?: unknown
    }
    if (record.name === 'AbortError' || record.name === 'TimeoutError') {
      return true
    }
    if (
      typeof record.message === 'string' &&
      /\btimed out\b/i.test(record.message)
    ) {
      return true
    }
    current = record.cause
  }
  return false
}

function formatHttpFailure(
  method: string,
  path: string,
  error: unknown,
): string {
  const prefix = `${method} ${path} failed`
  const code = errorCodeOf(error)
  switch (code) {
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      return `${prefix}: request timed out`
    case 'ECONNREFUSED':
      return `${prefix}: connection refused (is the agent server running?)`
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `${prefix}: DNS lookup failed for host`
    case 'EPERM':
    case 'EACCES':
      return `${prefix}: network access denied (EPERM/EACCES)`
    default:
      break
  }
  if (code === undefined && isTimeoutError(error)) {
    return `${prefix}: request timed out`
  }
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? prefix : `${prefix}: ${message}`
}

function payloadText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (value === undefined || value === null) {
    return ''
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Universal remote HTTP driver for OpenClaw, remote Hermes gateways, custom
 * webhooks and `/v1/runs` style async agents. All I/O goes through an
 * injectable `fetch`, so tests run fully offline.
 */
export class HttpAgentDriver implements AgentDriver {
  readonly kind = 'http-agent'
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: true,
    approvalGate: false,
  }

  private readonly fetchImpl: typeof fetch
  private readonly env: NodeJS.ProcessEnv

  constructor(options: HttpAgentDriverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.env = options.env ?? process.env
  }

  private headers(config: HttpAgentConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...config.headers,
    }
    const token =
      config.bearerToken ??
      (config.bearerTokenEnv !== undefined
        ? this.env[config.bearerTokenEnv]
        : undefined)
    if (token !== undefined && token !== '') {
      headers['Authorization'] = `Bearer ${token}`
    }
    return headers
  }

  private async timedFetch(
    url: string,
    init: RequestInit,
    controller: AbortController,
    timeoutMs: number,
  ): Promise<Response> {
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    let timeoutTimer: NodeJS.Timeout | undefined
    try {
      const request = this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      })
      request.catch(() => undefined)
      const timeout = new Promise<never>((_resolve, reject) => {
        timeoutTimer = setTimeout(() => {
          controller.abort()
          reject(new Error(`Request timed out after ${timeoutMs} ms`))
        }, timeoutMs)
        timeoutTimer.unref?.()
      })
      return await Promise.race([request, timeout])
    } finally {
      clearTimeout(timer)
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
      }
    }
  }

  async healthcheck(
    config: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = HttpAgentConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const http = parsed.data
    const controller = new AbortController()
    try {
      const response = await this.timedFetch(
        joinUrl(http.baseUrl, http.healthPath),
        { method: 'GET', headers: this.headers(http) },
        controller,
        3000,
      )
      return {
        ok: response.ok,
        detail: `GET ${http.healthPath} -> ${response.status}`,
      }
    } catch (error) {
      return {
        ok: false,
        detail: formatHttpFailure('GET', http.healthPath, error),
      }
    }
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = HttpAgentConfigSchema.parse(rawConfig)
    switch (config.mode) {
      case 'webhook':
        return this.startWebhook(input, config, emit)
      case 'runs':
        return this.startRuns(input, config, emit)
      case 'openai-chat':
        return this.startOpenAiChat(input, config, emit)
    }
  }

  private startWebhook(
    input: RunInput,
    config: HttpAgentConfig,
    emit: (event: NormalizedEvent) => void,
  ): RunHandle {
    let cancelled = false
    let settled = false
    const controller = new AbortController()

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
      if (event.type === 'completed' || event.type === 'error') {
        settled = true
      }
    }
    const fail = (code: string, message: string): void => {
      if (!settled && !cancelled) {
        emitOnce({ type: 'error', code, message, recoverable: false })
      }
    }

    void (async () => {
      try {
        const response = await this.timedFetch(
          joinUrl(config.baseUrl, config.requestPath),
          {
            method: 'POST',
            headers: this.headers(config),
            body: JSON.stringify({
              runId: input.runId,
              prompt: input.prompt,
              sessionId: input.externalSessionId,
              cwd: input.cwd,
              securityMode: input.securityMode,
              model: config.model,
            }),
          },
          controller,
          config.requestTimeoutMs,
        )
        if (response.status === 401 || response.status === 403) {
          fail(
            'HTTP_AGENT_AUTH_FAILED',
            `POST ${config.requestPath} -> ${response.status}. Check the bearer token.`,
          )
          return
        }
        if (!response.ok) {
          const body = await response.text().catch(() => '')
          fail(
            'HTTP_AGENT_REQUEST_FAILED',
            `POST ${config.requestPath} -> ${response.status} ${body.slice(0, 300)}`,
          )
          return
        }
        const payload = (await response.json().catch(() => null)) as unknown
        const record = asRecord(payload)
        if (record === null) {
          fail(
            'HTTP_AGENT_INVALID_JSON',
            'The remote agent did not return a JSON object',
          )
          return
        }

        const sessionId =
          asString(getJsonPath(record, config.sessionIdJsonPath)) ??
          asString(record['session_id'])
        if (sessionId !== undefined) {
          emitOnce({ type: 'session_bound', externalSessionId: sessionId })
        }

        const result =
          getJsonPath(record, config.resultJsonPath) ??
          record['text'] ??
          record['output'] ??
          record['response'] ??
          record['message']
        emitOnce({ type: 'completed', rawText: payloadText(result) })
      } catch (error) {
        fail(
          'HTTP_AGENT_REQUEST_FAILED',
          formatHttpFailure('POST', config.requestPath, error),
        )
      }
    })()

    return {
      cancel: async (): Promise<void> => {
        cancelled = true
        controller.abort()
      },
    }
  }

  private startRuns(
    input: RunInput,
    config: HttpAgentConfig,
    emit: (event: NormalizedEvent) => void,
  ): RunHandle {
    let cancelled = false
    let settled = false
    let remoteRunId: string | undefined
    let wakePoll: (() => void) | undefined
    let pollTimer: NodeJS.Timeout | undefined
    let lastRequest = { method: 'POST', path: config.runsPath }
    const controllers = new Set<AbortController>()

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
      if (event.type === 'completed' || event.type === 'error') {
        settled = true
      }
    }
    const fail = (code: string, message: string): void => {
      if (!settled && !cancelled) {
        emitOnce({ type: 'error', code, message, recoverable: false })
      }
    }
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolveSleep) => {
        pollTimer = setTimeout(() => {
          pollTimer = undefined
          resolveSleep()
        }, ms)
        pollTimer.unref?.()
        wakePoll = () => {
          if (pollTimer !== undefined) {
            clearTimeout(pollTimer)
            pollTimer = undefined
          }
          resolveSleep()
        }
      })

    const requestJson = async (
      url: string,
      init: RequestInit,
    ): Promise<{ response: Response; payload: JsonRecord | null }> => {
      const controller = new AbortController()
      controllers.add(controller)
      try {
        const response = await this.timedFetch(
          url,
          init,
          controller,
          config.requestTimeoutMs,
        )
        const payload = (await response.json().catch(() => null)) as unknown
        return { response, payload: asRecord(payload) }
      } finally {
        controllers.delete(controller)
      }
    }

    void (async () => {
      try {
        const created = await requestJson(
          joinUrl(config.baseUrl, config.runsPath),
          {
            method: 'POST',
            headers: this.headers(config),
            body: JSON.stringify({
              prompt: input.prompt,
              sessionId: input.externalSessionId,
              cwd: input.cwd,
              securityMode: input.securityMode,
              model: config.model,
            }),
          },
        )
        if (
          created.response.status === 401 ||
          created.response.status === 403
        ) {
          fail(
            'HTTP_AGENT_AUTH_FAILED',
            `POST ${config.runsPath} -> ${created.response.status}. Check the bearer token.`,
          )
          return
        }
        if (!created.response.ok || created.payload === null) {
          fail(
            'HTTP_AGENT_REQUEST_FAILED',
            `POST ${config.runsPath} -> ${created.response.status}`,
          )
          return
        }

        const payload = created.payload
        remoteRunId =
          asString(payload['runId']) ??
          asString(payload['id']) ??
          asString(payload['run_id'])
        if (remoteRunId === undefined) {
          fail(
            'HTTP_AGENT_RUN_ID_MISSING',
            'The remote run response did not include a run id',
          )
          return
        }
        const sessionId =
          asString(payload['sessionId']) ?? asString(payload['session_id'])
        if (sessionId !== undefined) {
          emitOnce({ type: 'session_bound', externalSessionId: sessionId })
        }

        const initialResult =
          getJsonPath(payload, config.resultJsonPath) ??
          payload['result'] ??
          payload['output'] ??
          payload['text']
        if (
          (payload['status'] === 'completed' ||
            payload['status'] === 'succeeded' ||
            payload['status'] === 'done') &&
          initialResult !== undefined
        ) {
          emitOnce({
            type: 'completed',
            rawText: payloadText(initialResult),
          })
          return
        }

        let lastProgress = ''
        for (;;) {
          if (cancelled || settled) {
            return
          }
          await sleep(config.pollIntervalMs)
          if (cancelled || settled) {
            return
          }

          const pollPath = `${config.runsPath}/${encodeURIComponent(remoteRunId)}`
          lastRequest = { method: 'GET', path: pollPath }
          const polled = await requestJson(joinUrl(config.baseUrl, pollPath), {
            method: 'GET',
            headers: this.headers(config),
          })
          if (
            polled.response.status === 401 ||
            polled.response.status === 403
          ) {
            fail(
              'HTTP_AGENT_AUTH_FAILED',
              `GET ${config.runsPath} -> ${polled.response.status}. Check the bearer token.`,
            )
            return
          }
          if (!polled.response.ok || polled.payload === null) {
            fail(
              'HTTP_AGENT_REQUEST_FAILED',
              `GET ${config.runsPath}/${remoteRunId} -> ${polled.response.status}`,
            )
            return
          }

          const progress = polled.payload
          const tool =
            asString(progress['tool']) ?? asString(progress['currentTool'])
          const progressText = asString(progress['progress'])
          const fingerprint = `${tool ?? ''}|${progressText ?? ''}`
          if (
            (tool !== undefined || progressText !== undefined) &&
            fingerprint !== lastProgress
          ) {
            lastProgress = fingerprint
            emitOnce({
              type: 'progress',
              ...(tool !== undefined ? { toolName: tool } : {}),
              summary: progressText ?? `Using ${tool ?? 'tool'}`,
            })
          }

          const status = asString(progress['status'])
          if (
            status === 'completed' ||
            status === 'succeeded' ||
            status === 'done'
          ) {
            emitOnce({
              type: 'completed',
              rawText: payloadText(
                getJsonPath(progress, config.resultJsonPath) ??
                  progress['output'] ??
                  progress['text'],
              ),
            })
            return
          }
          if (status === 'failed' || status === 'error') {
            fail(
              'HTTP_AGENT_RUN_FAILED',
              asString(progress['error']) ?? 'Remote run failed',
            )
            return
          }
        }
      } catch (error) {
        fail(
          'HTTP_AGENT_REQUEST_FAILED',
          formatHttpFailure(lastRequest.method, lastRequest.path, error),
        )
      }
    })()

    return {
      cancel: async (): Promise<void> => {
        cancelled = true
        wakePoll?.()
        for (const controller of [...controllers]) {
          controller.abort()
        }
        if (remoteRunId !== undefined) {
          const controller = new AbortController()
          try {
            await this.timedFetch(
              joinUrl(
                config.baseUrl,
                `${config.runsPath}/${encodeURIComponent(remoteRunId)}/cancel`,
              ),
              { method: 'POST', headers: this.headers(config) },
              controller,
              3000,
            )
          } catch {
            // Best-effort remote cancellation.
          }
        }
      },
    }
  }

  private startOpenAiChat(
    input: RunInput,
    config: HttpAgentConfig,
    emit: (event: NormalizedEvent) => void,
  ): RunHandle {
    let cancelled = false
    let settled = false
    const controller = new AbortController()

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
      if (event.type === 'completed' || event.type === 'error') {
        settled = true
      }
    }
    const fail = (code: string, message: string): void => {
      if (!settled && !cancelled) {
        emitOnce({ type: 'error', code, message, recoverable: false })
      }
    }

    const path =
      config.requestPath === '/v1/ask'
        ? '/chat/completions'
        : config.requestPath

    void (async () => {
      try {
        const response = await this.timedFetch(
          joinUrl(config.baseUrl, path),
          {
            method: 'POST',
            headers: this.headers(config),
            body: JSON.stringify({
              model: config.model ?? 'default',
              messages: [{ role: 'user', content: input.prompt }],
              user: input.externalSessionId,
            }),
          },
          controller,
          config.requestTimeoutMs,
        )
        if (response.status === 401 || response.status === 403) {
          fail(
            'HTTP_AGENT_AUTH_FAILED',
            `POST ${path} -> ${response.status}. Check the bearer token.`,
          )
          return
        }
        if (!response.ok) {
          const body = await response.text().catch(() => '')
          fail(
            'HTTP_AGENT_REQUEST_FAILED',
            `POST ${path} -> ${response.status} ${body.slice(0, 300)}`,
          )
          return
        }
        const payload = (await response.json().catch(() => null)) as unknown
        const record = asRecord(payload)
        const choices = Array.isArray(record?.['choices'])
          ? record['choices']
          : []
        const first = asRecord(choices[0])
        const message = asRecord(first?.['message'])
        const content = asString(message?.['content'])
        if (content === undefined) {
          fail(
            'HTTP_AGENT_INVALID_RESPONSE',
            'The OpenAI-compatible response did not include choices[0].message.content',
          )
          return
        }
        emitOnce({ type: 'completed', rawText: content })
      } catch (error) {
        fail(
          'HTTP_AGENT_REQUEST_FAILED',
          formatHttpFailure('POST', path, error),
        )
      }
    })()

    return {
      cancel: async (): Promise<void> => {
        cancelled = true
        controller.abort()
      },
    }
  }
}
