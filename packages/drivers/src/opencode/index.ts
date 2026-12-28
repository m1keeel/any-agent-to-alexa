import { z } from 'zod'
import {
  DriverError,
  sanitizeProgressTarget,
  type AgentCapabilities,
  type AgentDriver,
  type HealthcheckResult,
  type NormalizedEvent,
  type ProgressTargetKind,
  type RunHandle,
  type RunInput,
} from '@any-agent-alexa/core'
import { AcpDriver } from '../acp/index.js'
import { initializeAcp } from '../acp/handshake.js'
import { rejectLegacyPauseOnWriteKey } from '../shared/index.js'
import {
  OpenCodeTransportPreferenceSchema,
  OpenCodeVersionPreferenceSchema,
  selectOpenCodeTransport,
  type OpenCodeSelectionResult,
} from './selection.js'
import {
  detectOpenCodeVersion,
  type VersionDetectionResult,
} from './version.js'

export const OpenCodeConfigSchema = rejectLegacyPauseOnWriteKey(
  z.object({
    baseUrl: z.url().default('http://127.0.0.1:4096'),
    directory: z.string().min(1).optional(),
    auth: z
      .object({
        username: z.string().optional(),
        password: z.string().optional(),
        bearerToken: z.string().optional(),
      })
      .optional(),
    agent: z.string().min(1).optional(),
    model: z
      .object({
        providerID: z.string().min(1),
        modelID: z.string().min(1),
      })
      .optional(),
    /** OpenCode executable, or the installer's `opencode2` 2.x alias. */
    opencodeBinary: z.string().min(1).default('opencode'),
    version: OpenCodeVersionPreferenceSchema.default('auto'),
    transport: OpenCodeTransportPreferenceSchema.default('auto'),
    env: z.record(z.string(), z.string()).optional(),
    acpInitTimeoutMs: z.number().int().positive().default(10000),
    /**
     * In OpenCode 1.x HTTP this holds `permission.updated` events for a second
     * verbal PIN. In OpenCode 2.x ACP turns are authorized by the pre-flight
     * verbal PIN because OpenCode 2.x does not emit
     * `session/request_permission` by default; the flag is intentionally ignored
     * there (and `doctor` warns when it is set).
     */
    requireMidRunPin: z.boolean().default(false),
    keepAliveMs: z.number().int().min(0).max(600000).default(120000),
  }),
)

export type OpenCodeConfig = z.infer<typeof OpenCodeConfigSchema>

export interface OpenCodeDriverOptions {
  fetchImpl?: typeof fetch
  detectVersion?: (binary: string) => Promise<VersionDetectionResult>
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function truncate(input: string, max = 500): string {
  return input.length <= max ? input : input.slice(input.length - max)
}

function isPlainRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Verified against OpenCode v2.6.7 in isolated ACP sessions: OPENCODE_CONFIG_CONTENT
// is accepted without startup validation errors, and plan mode otherwise allows
// shell execution without emitting session/request_permission.
const READ_ONLY_OPENCODE_PERMISSION = {
  shell: 'ask',
  edit: 'deny',
} as const

function applyReadOnlyOpenCodePermission(existing: unknown): unknown {
  if (existing === 'deny') {
    return existing
  }
  if (existing === 'ask') {
    return {
      '*': 'ask',
      ...READ_ONLY_OPENCODE_PERMISSION,
    }
  }
  if (!isPlainRecord(existing)) {
    return { ...READ_ONLY_OPENCODE_PERMISSION }
  }
  const next: JsonRecord = { ...existing }
  const existingShell = next['shell']
  delete next['shell']
  delete next['edit']
  next['shell'] = existingShell === 'deny' ? 'deny' : 'ask'
  next['edit'] = 'deny'
  return next
}

function mergeReadOnlyOpenCodeConfig(raw: string | undefined): string {
  let base: JsonRecord = {}
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isPlainRecord(parsed)) {
        base = { ...parsed }
      }
    } catch {
      // Replace malformed user config so the read-only rules are still applied.
    }
  }
  base['permission'] = applyReadOnlyOpenCodePermission(base['permission'])
  if (base['permissions'] !== undefined) {
    base['permissions'] = applyReadOnlyOpenCodePermission(base['permissions'])
  }
  const agent = base['agent']
  if (isPlainRecord(agent)) {
    const plan = agent['plan']
    if (isPlainRecord(plan)) {
      const nextPlan: JsonRecord = { ...plan }
      for (const key of ['permission', 'permissions'] as const) {
        if (nextPlan[key] !== undefined) {
          nextPlan[key] = applyReadOnlyOpenCodePermission(nextPlan[key])
        }
      }
      base['agent'] = { ...agent, plan: nextPlan }
    }
  }
  return JSON.stringify(base)
}

function extractToolProgressTarget(part: JsonRecord): {
  target?: string
  targetKind?: ProgressTargetKind
} {
  const state = asRecord(part['state'])
  const input =
    asRecord(state?.['input']) ?? asRecord(part['input']) ?? undefined
  if (input === undefined) {
    return {}
  }
  const candidates: Array<[ProgressTargetKind, unknown]> = [
    ['file', input['file_path'] ?? input['filePath'] ?? input['path']],
    ['command', input['command']],
    ['host', input['url']],
  ]
  for (const [targetKind, raw] of candidates) {
    if (typeof raw === 'string' && raw.trim() !== '') {
      const target = sanitizeProgressTarget(targetKind, raw)
      if (target !== undefined) {
        return { target, targetKind }
      }
    }
  }
  return {}
}

const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024
const MAX_TEXT_CHARS = 2 * 1024 * 1024

/**
 * OpenCode HTTP + SSE driver. All network I/O goes through an injectable
 * `fetch`, so the full protocol is unit-testable against an ephemeral server.
 */
export class OpenCodeDriver implements AgentDriver {
  readonly kind = 'opencode'
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: false,
    approvalGate: true,
  }

  private readonly fetchImpl: typeof fetch
  private readonly detectVersion: (
    binary: string,
  ) => Promise<VersionDetectionResult>
  private readonly acpDriver = new AcpDriver()

  constructor(options: OpenCodeDriverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.detectVersion =
      options.detectVersion ??
      ((binary: string) => detectOpenCodeVersion(binary))
  }

  /** Exposes the version/transport decision for `doctor` and logs. */
  async inspect(
    rawConfig: Record<string, unknown>,
  ): Promise<OpenCodeSelectionResult> {
    const parsed = OpenCodeConfigSchema.safeParse(rawConfig)
    if (!parsed.success) {
      return {
        ok: false,
        code: 'OPENCODE_CONFIG_INVALID',
        message: parsed.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          )
          .join('; '),
        binary: 'opencode',
      }
    }
    return await this.select(parsed.data)
  }

  private async select(
    config: OpenCodeConfig,
  ): Promise<OpenCodeSelectionResult> {
    return await selectOpenCodeTransport({
      binary: config.opencodeBinary,
      version: config.version,
      transport: config.transport,
      detect: this.detectVersion,
    })
  }

  private acpEnv(
    config: OpenCodeConfig,
    securityMode?: RunInput['securityMode'],
    major?: 1 | 2,
  ): Record<string, string> {
    const configuredEnv = config.env ?? {}
    const readOnlyPermissionGate = securityMode === 'read-only' && major === 2
    return {
      ...configuredEnv,
      ...(readOnlyPermissionGate
        ? {
            OPENCODE_CONFIG_CONTENT: mergeReadOnlyOpenCodeConfig(
              configuredEnv['OPENCODE_CONFIG_CONTENT'],
            ),
          }
        : {}),
      // Mandatory OpenCode ACP environment; user env cannot override it.
      OPENCODE_CLIENT: 'acp',
      OPENCODE_ENABLE_QUESTION_TOOL: 'false',
    }
  }

  private acpConfig(
    config: OpenCodeConfig,
    securityMode: RunInput['securityMode'],
    major: 1 | 2,
  ): Record<string, unknown> {
    const readOnlyPermissionGate = securityMode === 'read-only' && major === 2
    return {
      command: config.opencodeBinary,
      args: ['acp'],
      env: this.acpEnv(config, securityMode, major),
      initTimeoutMs: config.acpInitTimeoutMs,
      requireMidRunPin: config.requireMidRunPin,
      keepAliveMs: config.keepAliveMs,
      ...(securityMode === 'read-only' ? { sessionMode: 'plan' } : {}),
      ...(readOnlyPermissionGate ? { deferReadOnlyExecuteStub: true } : {}),
    }
  }

  private headers(config: OpenCodeConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (config.directory !== undefined) {
      headers['x-opencode-directory'] = config.directory
    }
    if (config.auth?.bearerToken !== undefined) {
      headers['Authorization'] = `Bearer ${config.auth.bearerToken}`
    } else if (
      config.auth?.username !== undefined ||
      config.auth?.password !== undefined
    ) {
      const username = config.auth.username ?? ''
      const password = config.auth.password ?? ''
      headers['Authorization'] =
        `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
    }
    return headers
  }

  async healthcheck(
    rawConfig: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = OpenCodeConfigSchema.safeParse(rawConfig)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const config = parsed.data

    const selection = await this.select(config)
    if (!selection.ok) {
      return { ok: false, detail: `${selection.code}: ${selection.message}` }
    }

    if (selection.transport === 'acp') {
      const handshake = await initializeAcp({
        command: config.opencodeBinary,
        args: ['acp'],
        env: this.acpEnv(config),
        timeoutMs: Math.min(config.acpInitTimeoutMs, 5000),
      })
      return {
        ok: handshake.ok,
        detail: `${selection.reason}; ${handshake.detail}`,
      }
    }

    return await this.healthcheckHttp(config, selection.reason)
  }

  private async healthcheckHttp(
    config: OpenCodeConfig,
    selectionReason: string,
  ): Promise<HealthcheckResult> {
    const baseUrl = config.baseUrl.replace(/\/+$/, '')
    const headers = this.headers(config)
    let lastDetail = 'OpenCode healthcheck failed'

    for (const path of ['/global/health', '/session']) {
      try {
        const response = await this.fetchImpl(`${baseUrl}${path}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(3000),
        })
        const body = await response.text()
        const contentType = (
          response.headers.get('content-type') ?? ''
        ).toLowerCase()
        if (
          response.ok &&
          (contentType.includes('application/json') || contentType === '')
        ) {
          return {
            ok: true,
            detail: `${selectionReason}; GET ${path} -> ${response.status}`,
          }
        }
        if (response.ok && contentType.toLowerCase().includes('text/html')) {
          lastDetail =
            `${selectionReason}; GET ${path} returned HTML. ` +
            'This looks like OpenCode 2.x behind the 1.x HTTP API; use transport=auto or acp.'
        } else if (response.status === 401 || response.status === 403) {
          lastDetail =
            `${selectionReason}; GET ${path} -> ${response.status}. ` +
            'Check driverConfig.auth for the OpenCode server credentials.'
        } else {
          lastDetail =
            `${selectionReason}; GET ${path} -> ${response.status} ` +
            `(${contentType || 'unknown content type'}${body === '' ? '' : `, ${truncate(body, 120)}`})`
        }
      } catch (error) {
        lastDetail = `GET ${path} failed: ${(error as Error).message}`
      }
    }
    return { ok: false, detail: lastDetail }
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = OpenCodeConfigSchema.parse(rawConfig)
    const selection = await this.select(config)
    if (!selection.ok) {
      throw new DriverError(selection.code, selection.message)
    }
    if (selection.transport === 'acp') {
      // Reuse the generic ACP driver; OpenCode 2.x speaks ACP via `opencode acp`.
      // Model/agent flags are intentionally not passed: OpenCode reads them
      // from the project/global opencode.json.
      return await this.acpDriver.startRun(
        input,
        this.acpConfig(config, input.securityMode, selection.major),
        emit,
      )
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '')
    const headers = this.headers(config)

    let settled = false
    let cancelled = false
    let sessionId = input.externalSessionId
    const pendingPermissions = new Set<string>()

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
    }

    const fail = (code: string, message: string): void => {
      if (settled) {
        return
      }
      emitOnce({ type: 'error', code, message, recoverable: false })
      settled = true
    }

    if (sessionId === undefined) {
      let response: Response
      try {
        response = await this.fetchImpl(`${baseUrl}/session`, {
          method: 'POST',
          headers,
        })
      } catch (error) {
        throw new DriverError(
          'OPENCODE_SESSION_CREATE_FAILED',
          `Cannot create OpenCode session: ${(error as Error).message}`,
        )
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '')
        if (response.status === 401 || response.status === 403) {
          throw new DriverError(
            'OPENCODE_HTTP_AUTH_FAILED',
            `POST /session -> ${response.status}. Check driverConfig.auth for the OpenCode server credentials.`,
          )
        }
        throw new DriverError(
          'OPENCODE_SESSION_CREATE_FAILED',
          `POST /session -> ${response.status} ${truncate(body)}`,
        )
      }
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.toLowerCase().includes('text/html')) {
        throw new DriverError(
          'OPENCODE_TRANSPORT_MISMATCH',
          'OpenCode returned HTML on POST /session. This looks like OpenCode 2.x behind the 1.x HTTP API; use transport=auto or transport=acp.',
        )
      }
      const payload = asRecord(await response.json().catch(() => null))
      const id = asString(payload?.['id']) ?? asString(payload?.['sessionId'])
      if (id === undefined) {
        throw new DriverError(
          'OPENCODE_SESSION_CREATE_FAILED',
          'OpenCode /session response did not include an id',
        )
      }
      sessionId = id
      emitOnce({ type: 'session_bound', externalSessionId: id })
    }

    const activeSessionId = sessionId
    const sseAbort = new AbortController()
    let sseResponse: Response
    try {
      sseResponse = await withTimeout(
        this.fetchImpl(`${baseUrl}/event`, {
          method: 'GET',
          headers,
          signal: sseAbort.signal,
        }),
        5000,
        () => sseAbort.abort(),
        'OPENCODE_SSE_TIMEOUT',
      )
    } catch (error) {
      throw new DriverError(
        'OPENCODE_SSE_FAILED',
        `Cannot connect to OpenCode event stream: ${(error as Error).message}`,
      )
    }

    if (!sseResponse.ok || sseResponse.body === null) {
      sseAbort.abort()
      throw new DriverError(
        'OPENCODE_SSE_FAILED',
        `GET /event -> ${sseResponse.status} (expected 200 text/event-stream)`,
      )
    }
    const sseContentType = (
      sseResponse.headers.get('content-type') ?? ''
    ).toLowerCase()
    if (!sseContentType.includes('text/event-stream')) {
      sseAbort.abort()
      throw new DriverError(
        'OPENCODE_TRANSPORT_MISMATCH',
        `GET /event returned "${sseContentType || 'unknown content type'}" instead of text/event-stream. This looks like OpenCode 2.x behind the 1.x HTTP API; use transport=auto or transport=acp.`,
      )
    }

    const textByPart = new Map<string, string>()
    const roleByMessageId = new Map<string, string>()
    let textChars = 0
    const assembledText = (): string =>
      [...textByPart.values()].join('\n').trim()

    const storeText = (partId: string, value: string): void => {
      const previous = textByPart.get(partId) ?? ''
      const room = Math.max(0, MAX_TEXT_CHARS - (textChars - previous.length))
      const next = value.length > room ? value.slice(0, room) : value
      textByPart.set(partId, next)
      textChars += next.length - previous.length
    }

    const postPermission = async (
      permissionId: string,
      allow: boolean,
    ): Promise<void> => {
      try {
        await this.fetchImpl(
          `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/permissions/${encodeURIComponent(permissionId)}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ response: allow ? 'once' : 'reject' }),
          },
        )
      } catch {
        // Permission responses are best-effort; fail-closed read-only still emits
        // needs_approval and the JobManager cancels the run.
      }
    }

    const handlePermission = async (properties: JsonRecord): Promise<void> => {
      const permission = asRecord(properties['permission'])
      const permissionId =
        asString(permission?.['id']) ??
        asString(properties['permissionId']) ??
        asString(properties['permissionID']) ??
        asString(properties['id'])
      const title =
        asString(permission?.['title']) ??
        asString(properties['title']) ??
        'Permission requested'
      if (permissionId === undefined) {
        return
      }
      if (input.securityMode === 'auto') {
        await postPermission(permissionId, true)
        return
      }
      if (input.securityMode === 'read-only') {
        // Reject the subprocess immediately and let JobManager fail closed.
        pendingPermissions.add(permissionId)
        await postPermission(permissionId, false)
        emitOnce({
          type: 'needs_approval',
          approvalId: permissionId,
          summary: title,
        })
        return
      }
      // confirm-write: the pre-flight PIN already authorized the turn. Holding
      // for a second PIN is opt-in through requireMidRunPin.
      if (config.requireMidRunPin) {
        pendingPermissions.add(permissionId)
        emitOnce({
          type: 'needs_approval',
          approvalId: permissionId,
          summary: title,
        })
        return
      }
      await postPermission(permissionId, true)
    }

    const handleEvent = async (payload: JsonRecord): Promise<void> => {
      const type = asString(payload['type'])
      const properties = asRecord(payload['properties']) ?? {}
      const part = asRecord(properties['part'])
      const info = asRecord(properties['info'])
      const eventSessionId =
        asString(properties['sessionID']) ??
        asString(properties['sessionId']) ??
        asString(part?.['sessionID']) ??
        asString(info?.['sessionID'])
      if (eventSessionId !== undefined && eventSessionId !== activeSessionId) {
        return
      }

      if (type === 'message.updated') {
        const messageId =
          asString(info?.['id']) ?? asString(properties['messageID'])
        const role = asString(info?.['role']) ?? asString(properties['role'])
        if (messageId !== undefined && role !== undefined) {
          roleByMessageId.set(messageId, role)
        }
        return
      }

      if (type === 'message.part.updated' && part !== null) {
        const partType = asString(part['type'])
        if (partType === 'text') {
          const messageId =
            asString(part['messageID']) ?? asString(part['messageId'])
          const role =
            asString(part['role']) ??
            (messageId !== undefined
              ? roleByMessageId.get(messageId)
              : undefined)
          // Only assistant text is spoken. Unknown roles are skipped
          // (fail-closed) to avoid concatenating the user's prompt back into
          // the answer when OpenCode omits `role` on a part.
          if (role !== 'assistant') {
            return
          }
          const partId = asString(part['id']) ?? messageId ?? 'text'
          if (typeof part['text'] === 'string') {
            storeText(partId, part['text'])
          }
          return
        }
        if (partType === 'tool') {
          const toolName = asString(part['tool']) ?? 'tool'
          const progressTarget = extractToolProgressTarget(part)
          emitOnce({
            type: 'progress',
            toolName,
            summary: `Tool: ${toolName}`,
            ...progressTarget,
          })
        }
        return
      }

      if (type === 'permission.updated' || type === 'permission.asked') {
        await handlePermission(properties)
        return
      }

      if (type === 'session.idle') {
        if (settled || cancelled) {
          return
        }
        pendingPermissions.clear()
        emitOnce({ type: 'completed', rawText: assembledText() })
        settled = true
        sseAbort.abort()
        return
      }

      if (type === 'session.error') {
        pendingPermissions.clear()
        const errorValue = properties['error']
        const errorRecord = asRecord(errorValue)
        const message =
          asString(errorRecord?.['message']) ??
          asString(errorValue) ??
          'OpenCode session error'
        fail('OPENCODE_SESSION_ERROR', message)
        sseAbort.abort()
      }
    }

    const consumeSse = async (
      body: ReadableStream<Uint8Array>,
    ): Promise<void> => {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (!settled && !cancelled) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          buffer += decoder.decode(value, { stream: true })
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            fail(
              'OPENCODE_STREAM_OVERFLOW',
              'OpenCode SSE buffer exceeded 2 MiB',
            )
            sseAbort.abort()
            return
          }
          buffer = buffer.replace(/\r\n/g, '\n')
          let frameEnd = buffer.indexOf('\n\n')
          while (frameEnd >= 0) {
            const frame = buffer.slice(0, frameEnd)
            buffer = buffer.slice(frameEnd + 2)
            const data = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n')
            if (data !== '' && data !== '[DONE]') {
              try {
                const payload = asRecord(JSON.parse(data))
                if (payload !== null) {
                  await handleEvent(payload)
                }
              } catch {
                // Ignore malformed frames without killing the stream.
              }
            }
            if (settled || cancelled) {
              return
            }
            frameEnd = buffer.indexOf('\n\n')
          }
        }
        if (!settled && !cancelled) {
          fail(
            'OPENCODE_STREAM_CLOSED',
            'OpenCode event stream closed before session.idle',
          )
        }
      } catch (error) {
        if (!settled && !cancelled && (error as Error).name !== 'AbortError') {
          fail('OPENCODE_STREAM_ERROR', (error as Error).message)
        }
      } finally {
        try {
          await reader.cancel()
        } catch {
          // Stream already closed.
        }
      }
    }

    void consumeSse(sseResponse.body)

    const promptBody: JsonRecord = {
      parts: [{ type: 'text', text: input.prompt }],
    }
    if (config.model !== undefined) {
      promptBody['model'] = config.model
    }
    if (config.agent !== undefined) {
      promptBody['agent'] = config.agent
    }

    let promptResponse: Response
    try {
      promptResponse = await this.fetchImpl(
        `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/prompt_async`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(promptBody),
        },
      )
    } catch (error) {
      settled = true
      sseAbort.abort()
      throw new DriverError(
        'OPENCODE_PROMPT_FAILED',
        `Cannot dispatch prompt: ${(error as Error).message}`,
      )
    }

    if (!promptResponse.ok) {
      settled = true
      sseAbort.abort()
      const body = await promptResponse.text().catch(() => '')
      if (promptResponse.status === 401 || promptResponse.status === 403) {
        throw new DriverError(
          'OPENCODE_HTTP_AUTH_FAILED',
          `POST prompt_async -> ${promptResponse.status}. Check driverConfig.auth for the OpenCode server credentials.`,
        )
      }
      throw new DriverError(
        'OPENCODE_PROMPT_FAILED',
        `POST prompt_async -> ${promptResponse.status} ${truncate(body)}`,
      )
    }
    await promptResponse.text().catch(() => undefined)

    let cancelPromise: Promise<void> | null = null
    const handle: RunHandle = {
      cancel: async (): Promise<void> => {
        if (cancelPromise !== null) {
          return cancelPromise
        }
        cancelled = true
        sseAbort.abort()
        cancelPromise = (async () => {
          for (const permissionId of [...pendingPermissions]) {
            pendingPermissions.delete(permissionId)
            await postPermission(permissionId, false)
          }
          try {
            await this.fetchImpl(
              `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/abort`,
              {
                method: 'POST',
                headers,
                signal: AbortSignal.timeout(3000),
              },
            )
          } catch {
            // The daemon may already be gone; cancellation is best-effort.
          }
          settled = true
        })()
        return cancelPromise
      },
      respondApproval: async (
        approvalId: string,
        approved: boolean,
      ): Promise<void> => {
        pendingPermissions.delete(approvalId)
        await postPermission(approvalId, approved)
      },
    }

    return handle
  }

  async disposeSession(externalSessionId: string): Promise<void> {
    await this.acpDriver.disposeSession(externalSessionId)
  }

  async shutdown(): Promise<void> {
    await this.acpDriver.shutdown()
  }
}

/** Helper used by `doctor` to report version/transport conflicts. */
export async function inspectOpenCodeConfig(
  rawConfig: Record<string, unknown>,
  options: OpenCodeDriverOptions = {},
): Promise<OpenCodeSelectionResult> {
  return await new OpenCodeDriver(options).inspect(rawConfig)
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
  code: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout()
      reject(new DriverError(code, `Timed out after ${ms} ms`))
    }, ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}
