import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import { OpenCodeDriver, type VersionDetectionResult } from '../src/index.js'

function version1(): Promise<VersionDetectionResult> {
  return Promise.resolve({
    ok: true,
    version: '1.18.31',
    major: 1,
    parsed: {
      major: 1,
      minor: 18,
      patch: 31,
      prerelease: null,
      raw: '1.18.31',
    },
  })
}

function httpDriver(
  options: { fetchImpl?: typeof fetch } = {},
): OpenCodeDriver {
  return new OpenCodeDriver({
    detectVersion: version1,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  })
}

interface TestState {
  sessionsCreated: number
  prompts: Array<{
    sessionId: string
    body: Record<string, unknown>
    authorization?: string
  }>
  permissions: Array<{ id: string; response?: string }>
  aborts: number
}

interface TestServer {
  baseUrl: string
  state: TestState
  close: () => Promise<void>
}

const servers: TestServer[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close()
  }
})

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function createOpenCodeServer(
  options: { failPrompt?: boolean } = {},
): Promise<TestServer> {
  const state: TestState = {
    sessionsCreated: 0,
    prompts: [],
    permissions: [],
    aborts: 0,
  }
  const clients = new Set<ServerResponse>()

  const sendEvent = (payload: unknown): void => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const client of clients) {
      if (!client.writableEnded) {
        client.write(frame)
      }
    }
  }

  const schedule = (callback: () => void, ms: number): void => {
    const timer = setTimeout(callback, ms)
    timer.unref?.()
  }

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const authorization = request.headers.authorization

      if (request.method === 'GET' && path === '/global/health') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ healthy: true }))
        return
      }

      if (request.method === 'POST' && path === '/session') {
        state.sessionsCreated += 1
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ id: 'oc-session' }))
        return
      }

      if (request.method === 'GET' && path === '/event') {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        response.write(': connected\n\n')
        clients.add(response)
        request.on('close', () => clients.delete(response))
        return
      }

      const permissionMatch = /^\/session\/([^/]+)\/permissions\/([^/]+)$/.exec(
        path,
      )
      if (request.method === 'POST' && permissionMatch !== null) {
        const permission = state.permissions.find(
          (entry) => entry.id === decodeURIComponent(permissionMatch[2] ?? ''),
        )
        const body = JSON.parse((await readBody(request)) || '{}') as {
          response?: string
        }
        if (permission !== undefined) {
          if (body.response !== undefined) {
            permission.response = body.response
          }
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }

      const abortMatch = /^\/session\/([^/]+)\/abort$/.exec(path)
      if (request.method === 'POST' && abortMatch !== null) {
        state.aborts += 1
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }

      const promptMatch = /^\/session\/([^/]+)\/prompt_async$/.exec(path)
      if (request.method === 'POST' && promptMatch !== null) {
        const rawBody = await readBody(request)
        const body = JSON.parse(rawBody || '{}') as Record<string, unknown>
        const sessionId = decodeURIComponent(promptMatch[1] ?? '')
        if (options.failPrompt === true) {
          response.writeHead(503, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'prompt rejected' }))
          return
        }
        state.prompts.push({
          sessionId,
          body,
          ...(authorization !== undefined ? { authorization } : {}),
        })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')

        const parts = Array.isArray(body['parts']) ? body['parts'] : []
        const first = parts[0] as { text?: string } | undefined
        const text = first?.text ?? ''

        if (text.includes('hang')) {
          return
        }
        if (text.includes('error')) {
          schedule(() => {
            sendEvent({
              type: 'session.error',
              properties: {
                sessionID: sessionId,
                error: { message: 'mock opencode error' },
              },
            })
          }, 10)
          return
        }
        if (text.includes('write')) {
          state.permissions.push({ id: 'perm-1' })
          schedule(() => {
            sendEvent({
              type: 'permission.updated',
              properties: {
                sessionID: sessionId,
                permission: { id: 'perm-1', title: 'Write file' },
              },
            })
          }, 10)
          schedule(() => {
            sendEvent({
              type: 'message.part.updated',
              properties: {
                sessionID: sessionId,
                part: {
                  id: 'p1',
                  type: 'text',
                  role: 'assistant',
                  text: 'Permission handled',
                },
              },
            })
            sendEvent({
              type: 'session.idle',
              properties: { sessionID: sessionId },
            })
          }, 60)
          return
        }

        if (text.includes('roles')) {
          schedule(() => {
            sendEvent({
              type: 'message.updated',
              properties: {
                sessionID: sessionId,
                info: { id: 'msg-user', sessionID: sessionId, role: 'user' },
              },
            })
          }, 5)
          schedule(() => {
            sendEvent({
              type: 'message.part.updated',
              properties: {
                sessionID: sessionId,
                part: {
                  id: 'part-user',
                  type: 'text',
                  messageID: 'msg-user',
                  text: 'USER PROMPT LEAK',
                },
              },
            })
          }, 10)
          schedule(() => {
            sendEvent({
              type: 'message.updated',
              properties: {
                sessionID: sessionId,
                info: {
                  id: 'msg-assistant',
                  sessionID: sessionId,
                  role: 'assistant',
                },
              },
            })
          }, 15)
          schedule(() => {
            sendEvent({
              type: 'message.part.updated',
              properties: {
                sessionID: sessionId,
                part: {
                  id: 'part-assistant',
                  type: 'text',
                  messageID: 'msg-assistant',
                  text: 'Assistant answer',
                },
              },
            })
            sendEvent({
              type: 'session.idle',
              properties: { sessionID: sessionId },
            })
          }, 20)
          return
        }

        schedule(() => {
          sendEvent({
            type: 'message.part.updated',
            properties: {
              sessionID: sessionId,
              part: text.includes('sensitive target')
                ? {
                    id: 't1',
                    type: 'tool',
                    tool: 'read',
                    state: { input: { file_path: '/repo/.env' } },
                  }
                : text.includes('command target')
                  ? {
                      id: 't1',
                      type: 'tool',
                      tool: 'bash',
                      state: {
                        input: { command: 'pnpm test --token=secret' },
                      },
                    }
                  : { id: 't1', type: 'tool', tool: 'bash' },
            },
          })
        }, 10)
        schedule(() => {
          sendEvent({
            type: 'message.part.updated',
            properties: {
              sessionID: sessionId,
              part: {
                id: 'p1',
                type: 'text',
                role: 'assistant',
                text: 'OpenCode answer',
              },
            },
          })
        }, 20)
        schedule(() => {
          sendEvent({
            type: 'session.idle',
            properties: { sessionID: sessionId },
          })
        }, 30)
        return
      }

      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'not_found', path }))
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    close: async () => {
      for (const client of clients) {
        client.end()
      }
      clients.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'oc-run-1',
    prompt: 'hello',
    securityMode: 'read-only',
    ...overrides,
  }
}

async function collect(
  driver: OpenCodeDriver,
  baseUrl: string,
  runInput: RunInput,
  extraConfig: Record<string, unknown> = {},
): Promise<{ events: NormalizedEvent[]; cancel: () => Promise<void> }> {
  const events: NormalizedEvent[] = []
  const handle = await driver.startRun(
    runInput,
    { baseUrl, ...extraConfig },
    (event) => events.push(event),
  )
  return { events, cancel: () => handle.cancel() }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for OpenCode event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('OpenCodeDriver', () => {
  it('creates a session, streams SSE text/tool updates and completes', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(driver, server.baseUrl, input(), {
      auth: { bearerToken: 'secret-token' },
    })
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'oc-session',
    })
    expect(events.find((event) => event.type === 'progress')).toMatchObject({
      toolName: 'bash',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'OpenCode answer',
    })
    expect(server.state.sessionsCreated).toBe(1)
    const prompt = server.state.prompts[0]
    expect(prompt?.sessionId).toBe('oc-session')
    expect(prompt?.authorization).toBe('Bearer secret-token')
    expect(prompt?.body['parts']).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('extracts sanitized SSE tool progress targets and redacts sensitive files', async () => {
    const commandServer = await createOpenCodeServer()
    servers.push(commandServer)
    const commandDriver = httpDriver()
    const command = await collect(
      commandDriver,
      commandServer.baseUrl,
      input({ prompt: 'command target' }),
    )
    await waitFor(() => command.events.some(settled))
    const commandProgress = command.events.find(
      (event) => event.type === 'progress',
    )
    expect(commandProgress).toMatchObject({
      type: 'progress',
      toolName: 'bash',
      target: 'pnpm test',
      targetKind: 'command',
    })
    expect(JSON.stringify(command.events)).not.toContain('secret')

    const sensitiveServer = await createOpenCodeServer()
    servers.push(sensitiveServer)
    const sensitiveDriver = httpDriver()
    const sensitive = await collect(
      sensitiveDriver,
      sensitiveServer.baseUrl,
      input({ prompt: 'sensitive target' }),
    )
    await waitFor(() => sensitive.events.some(settled))
    const sensitiveProgress = sensitive.events.find(
      (event) => event.type === 'progress',
    )
    expect(sensitiveProgress).toMatchObject({
      type: 'progress',
      toolName: 'read',
    })
    expect(sensitiveProgress).not.toHaveProperty('target')
    expect(sensitiveProgress).not.toHaveProperty('targetKind')
    expect(JSON.stringify(sensitive.events)).not.toContain('.env')
  })

  it('rejects write permissions and emits needs_approval in read-only mode', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(
      driver,
      server.baseUrl,
      input({ prompt: 'write a file' }),
    )

    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: 'perm-1',
      summary: 'Write file',
    })
    await waitFor(() => server.state.permissions[0]?.response !== undefined)
    expect(server.state.permissions[0]?.response).toBe('reject')
    await waitFor(() => events.some(settled))
  })

  it('allows write permissions automatically in auto mode', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(
      driver,
      server.baseUrl,
      input({ prompt: 'write a file', securityMode: 'auto' }),
    )
    await waitFor(() => server.state.permissions[0]?.response !== undefined)
    expect(server.state.permissions[0]?.response).toBe('once')
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
  })

  it('holds confirm-write permissions for a mid-run PIN and resolves them via respondApproval', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input({ prompt: 'write a file', securityMode: 'confirm-write' }),
      { baseUrl: server.baseUrl, requireMidRunPin: true },
      (event) => events.push(event),
    )

    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(server.state.permissions[0]?.response).toBeUndefined()

    await handle.respondApproval?.('perm-1', true)
    await waitFor(() => server.state.permissions[0]?.response === 'once')
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(true)
  })

  it('resolves held confirm-write permissions as rejected', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input({ prompt: 'write a file', securityMode: 'confirm-write' }),
      { baseUrl: server.baseUrl, requireMidRunPin: true },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    await handle.respondApproval?.('perm-1', false)
    await waitFor(() => server.state.permissions[0]?.response === 'reject')
  })

  it('auto-allows write permissions after pre-flight confirm-write approval', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'write a file', securityMode: 'confirm-write' }),
      { baseUrl: server.baseUrl },
      (event) => events.push(event),
    )
    await waitFor(() => server.state.permissions[0]?.response === 'once')
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
  })

  it('reuses an external session id without creating a new session', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(
      driver,
      server.baseUrl,
      input({ externalSessionId: 'existing' }),
    )
    await waitFor(() => events.some(settled))
    expect(server.state.sessionsCreated).toBe(0)
    expect(events.some((event) => event.type === 'session_bound')).toBe(false)
    expect(server.state.prompts[0]?.sessionId).toBe('existing')
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'OpenCode answer',
    })
  })

  it('reports session errors', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(
      driver,
      server.baseUrl,
      input({ prompt: 'error now' }),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'OPENCODE_SESSION_ERROR',
      message: 'mock opencode error',
    })
  })

  it('cancels by aborting SSE and posting the abort endpoint', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events, cancel } = await collect(
      driver,
      server.baseUrl,
      input({ prompt: 'hang' }),
    )
    await waitFor(() => server.state.prompts.length === 1)
    await cancel()
    await cancel()
    expect(server.state.aborts).toBe(1)
    expect(events.some(settled)).toBe(false)
  })

  it('healthchecks the server', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const result = await driver.healthcheck({ baseUrl: server.baseUrl })
    expect(result.ok).toBe(true)
    const missing = httpDriver({
      fetchImpl: async () => {
        throw new Error('connection refused')
      },
    })
    expect(
      (await missing.healthcheck({ baseUrl: 'http://127.0.0.1:1' })).ok,
    ).toBe(false)
  })

  it('does not concatenate user message text when parts omit role', async () => {
    const server = await createOpenCodeServer()
    servers.push(server)
    const driver = httpDriver()
    const { events } = await collect(
      driver,
      server.baseUrl,
      input({ prompt: 'roles please' }),
    )
    await waitFor(() => events.some(settled))
    const completed = events.find((event) => event.type === 'completed')
    expect(completed).toEqual({
      type: 'completed',
      rawText: 'Assistant answer',
    })
    expect((completed as { rawText: string }).rawText).not.toContain(
      'USER PROMPT LEAK',
    )
  })

  it('does not emit a spurious stream-closed error when prompt_async fails', async () => {
    const server = await createOpenCodeServer({ failPrompt: true })
    servers.push(server)
    const driver = httpDriver()
    const events: NormalizedEvent[] = []
    await expect(
      driver.startRun(input(), { baseUrl: server.baseUrl }, (event) =>
        events.push(event),
      ),
    ).rejects.toMatchObject({ code: 'OPENCODE_PROMPT_FAILED' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0)
  })

  it.each([true, false])(
    'rejects the removed pauseOnWriteInConfirmMode key before network calls (%s)',
    async (legacyValue) => {
      const driver = httpDriver({
        fetchImpl: async () => {
          throw new Error('fetch must not run for a rejected config')
        },
      })
      const config = { pauseOnWriteInConfirmMode: legacyValue }

      const health = await driver.healthcheck(config)
      expect(health.ok).toBe(false)
      expect(health.detail).toContain('rename it to requireMidRunPin')

      await expect(
        driver.startRun(
          input({ externalSessionId: 'existing' }),
          config,
          () => {},
        ),
      ).rejects.toThrow(/rename it to requireMidRunPin/)
    },
  )

  it('rejects invalid config before network calls', async () => {
    const driver = httpDriver()
    await expect(
      driver.startRun(input(), { baseUrl: 'not-a-url' }, () => {}),
    ).rejects.toBeInstanceOf(Error)
  })

  it('never treats HTML or 401 from an OpenCode 2.x web UI as a 1.x server', async () => {
    const server = createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/global/health') {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Authentication required' }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<html><body>OpenCode web UI</body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${address.port}`

    try {
      const driver = httpDriver()
      await expect(
        driver.startRun(input(), { baseUrl }, () => {}),
      ).rejects.toMatchObject({
        code: 'OPENCODE_TRANSPORT_MISMATCH',
      })
      const health = await driver.healthcheck({ baseUrl })
      expect(health.ok).toBe(false)
      expect(health.detail).toContain('HTML')
      expect(health.detail).toContain('transport=auto or acp')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('returns an actionable error for HTTP 401 authentication failures', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'Authentication required' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${address.port}`
    try {
      const driver = httpDriver()
      await expect(
        driver.startRun(input(), { baseUrl }, () => {}),
      ).rejects.toMatchObject({
        code: 'OPENCODE_HTTP_AUTH_FAILED',
      })
      const health = await driver.healthcheck({
        baseUrl,
        auth: { bearerToken: 'wrong' },
      })
      expect(health.ok).toBe(false)
      expect(health.detail).toContain('credentials')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
