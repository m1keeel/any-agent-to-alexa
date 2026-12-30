import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import { HttpAgentDriver } from '../src/index.js'

interface State {
  requests: Array<{
    method: string
    path: string
    body: string
    authorization?: string
  }>
  polls: number
  cancels: number
}

interface TestServer {
  baseUrl: string
  state: State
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

async function startServer(): Promise<TestServer> {
  const state: State = { requests: [], polls: 0, cancels: 0 }
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const body = request.method === 'POST' ? await readBody(request) : ''
      state.requests.push({
        method: request.method ?? '',
        path,
        body,
        ...(request.headers.authorization !== undefined
          ? { authorization: request.headers.authorization }
          : {}),
      })
      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }

      if (path === '/health') {
        json(200, { ok: true })
        return
      }

      if (path === '/v1/ask') {
        const parsed = JSON.parse(body || '{}') as { prompt?: string }
        if (parsed.prompt?.includes('auth')) {
          json(401, { error: 'unauthorized' })
          return
        }
        json(200, { sessionId: 'session-1', result: 'Webhook answer' })
        return
      }

      if (path === '/v1/runs' && request.method === 'POST') {
        const parsed = JSON.parse(body || '{}') as { prompt?: string }
        const prompt = parsed.prompt ?? ''
        if (prompt.includes('fail')) {
          json(200, {
            runId: 'run-fail',
            sessionId: 'session-1',
            status: 'running',
          })
          return
        }
        if (prompt.includes('kill')) {
          json(200, {
            runId: 'run-kill',
            sessionId: 'session-1',
            status: 'running',
          })
          return
        }
        json(200, { runId: 'run-1', sessionId: 'session-1', status: 'running' })
        return
      }

      const cancelMatch = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(path)
      if (request.method === 'POST' && cancelMatch !== null) {
        state.cancels += 1
        json(200, { cancelled: true })
        return
      }

      const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(path)
      if (request.method === 'GET' && runMatch !== null) {
        state.polls += 1
        const id = decodeURIComponent(runMatch[1] ?? '')
        if (id === 'run-fail') {
          json(200, { status: 'failed', error: 'remote exploded' })
          return
        }
        if (id === 'run-kill') {
          json(200, {
            status: 'running',
            progress: 'Still working',
            tool: 'bash',
          })
          return
        }
        if (state.polls === 1) {
          json(200, {
            status: 'running',
            progress: 'Running tests',
            tool: 'bash',
          })
          return
        }
        json(200, { status: 'completed', output: 'Remote answer' })
        return
      }

      if (path === '/chat/completions' || path === '/v1/chat/completions') {
        json(200, {
          choices: [{ message: { role: 'assistant', content: 'Chat answer' } }],
        })
        return
      }

      json(404, { error: 'not_found', path })
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const testServer: TestServer = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  servers.push(testServer)
  return testServer
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'http-run-1',
    prompt: 'hello remote',
    securityMode: 'read-only',
    ...overrides,
  }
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
  throw new Error('Timed out waiting for HTTP agent event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('HttpAgentDriver webhook', () => {
  it('posts the normalized request and completes with the JSON answer', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({
        prompt: 'hello remote',
        cwd: '/tmp/project',
        externalSessionId: 's-old',
      }),
      {
        baseUrl: server.baseUrl,
        mode: 'webhook',
        bearerToken: 'secret',
        model: 'fast-model',
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))

    expect(events).toContainEqual({
      type: 'session_bound',
      externalSessionId: 'session-1',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Webhook answer',
    })
    const request = server.state.requests.find(
      (entry) => entry.path === '/v1/ask',
    )
    expect(request?.authorization).toBe('Bearer secret')
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({
      runId: 'http-run-1',
      prompt: 'hello remote',
      sessionId: 's-old',
      cwd: '/tmp/project',
      securityMode: 'read-only',
      model: 'fast-model',
    })
  })

  it('maps 401 to HTTP_AGENT_AUTH_FAILED', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'auth check' }),
      { baseUrl: server.baseUrl, mode: 'webhook' },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HTTP_AGENT_AUTH_FAILED',
      recoverable: false,
    })
  })

  it('resolves bearerTokenEnv at request time', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver({ env: { REMOTE_TOKEN: 'from-env' } })
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input(),
      {
        baseUrl: server.baseUrl,
        mode: 'webhook',
        bearerTokenEnv: 'REMOTE_TOKEN',
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    const request = server.state.requests.find(
      (entry) => entry.path === '/v1/ask',
    )
    expect(request?.authorization).toBe('Bearer from-env')
  })

  it('healthchecks the configured health path', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    expect(await driver.healthcheck({ baseUrl: server.baseUrl })).toEqual({
      ok: true,
      detail: 'GET /health -> 200',
    })
  })

  it('formats common network failures cleanly for healthchecks', async () => {
    const causeError = (message: string, code: string): TypeError => {
      const error = new TypeError(message)
      ;(error as TypeError & { cause?: unknown }).cause = Object.assign(
        new Error(message),
        { code },
      )
      return error
    }
    const cases: Array<{
      label: string
      error: unknown
      expected: string
    }> = [
      {
        label: 'cause ECONNREFUSED',
        error: causeError('fetch failed', 'ECONNREFUSED'),
        expected:
          'GET /health failed: connection refused (is the agent server running?)',
      },
      {
        label: 'Bun message ECONNREFUSED',
        error: new Error(
          'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
        ),
        expected:
          'GET /health failed: connection refused (is the agent server running?)',
      },
      {
        label: 'cause ENOTFOUND',
        error: causeError('fetch failed', 'ENOTFOUND'),
        expected: 'GET /health failed: DNS lookup failed for host',
      },
      {
        label: 'cause EAI_AGAIN',
        error: causeError('fetch failed', 'EAI_AGAIN'),
        expected: 'GET /health failed: DNS lookup failed for host',
      },
      {
        label: 'Bun message EPERM',
        error: new Error('EPERM: Was there a typo in the url or port?'),
        expected: 'GET /health failed: network access denied (EPERM/EACCES)',
      },
      {
        label: 'cause EACCES',
        error: causeError('fetch failed', 'EACCES'),
        expected: 'GET /health failed: network access denied (EPERM/EACCES)',
      },
      {
        label: 'AbortError',
        error: Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
        }),
        expected: 'GET /health failed: request timed out',
      },
      {
        label: 'AbortError with arbitrary string code',
        error: Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'ABORT_ERR',
        }),
        expected: 'GET /health failed: request timed out',
      },
      {
        label: 'network code in cause beats unknown outer code',
        error: (() => {
          const error = Object.assign(new TypeError('fetch failed'), {
            code: 'ERR_CUSTOM',
          })
          ;(error as TypeError & { cause?: unknown }).cause = Object.assign(
            new Error('connect ECONNREFUSED'),
            { code: 'ECONNREFUSED' },
          )
          return error
        })(),
        expected:
          'GET /health failed: connection refused (is the agent server running?)',
      },
      {
        label: 'explicit network code beats AbortError name',
        error: Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'EPERM',
        }),
        expected: 'GET /health failed: network access denied (EPERM/EACCES)',
      },
      {
        label: 'timeout message',
        error: new Error('Request timed out after 3000 ms'),
        expected: 'GET /health failed: request timed out',
      },
      {
        label: 'ECONNREFUSED beats timeout wording',
        error: (() => {
          const error = new TypeError('request aborted after timeout')
          ;(error as TypeError & { cause?: unknown }).cause = Object.assign(
            new Error('connect failed'),
            { code: 'ECONNREFUSED' },
          )
          return error
        })(),
        expected:
          'GET /health failed: connection refused (is the agent server running?)',
      },
      {
        label: 'EPERM beats aborted wording',
        error: (() => {
          const error = new TypeError('timeout aborted')
          ;(error as TypeError & { cause?: unknown }).cause = Object.assign(
            new Error('denied'),
            { code: 'EPERM' },
          )
          return error
        })(),
        expected: 'GET /health failed: network access denied (EPERM/EACCES)',
      },
      {
        label: 'explicit ETIMEDOUT code',
        error: Object.assign(new Error('socket failed'), { code: 'ETIMEDOUT' }),
        expected: 'GET /health failed: request timed out',
      },
      {
        label: 'aborted TLS message is not a timeout',
        error: new Error('TLS handshake aborted'),
        expected: 'GET /health failed: TLS handshake aborted',
      },
      {
        label: 'unknown failure',
        error: new Error('socket hang up'),
        expected: 'GET /health failed: socket hang up',
      },
    ]
    for (const entry of cases) {
      const driver = new HttpAgentDriver({
        fetchImpl: (async () => {
          throw entry.error
        }) as unknown as typeof fetch,
      })
      expect(
        await driver.healthcheck({ baseUrl: 'https://agent.example.test' }),
        entry.label,
      ).toEqual({ ok: false, detail: entry.expected })
    }
  })

  it('preserves the configured health path in network failure details', async () => {
    const driver = new HttpAgentDriver({
      fetchImpl: (async () => {
        throw new Error('EPERM: Was there a typo in the url or port?')
      }) as unknown as typeof fetch,
    })
    expect(
      await driver.healthcheck({
        baseUrl: 'https://agent.example.test',
        healthPath: '/ready',
      }),
    ).toEqual({
      ok: false,
      detail: 'GET /ready failed: network access denied (EPERM/EACCES)',
    })
  })
})

describe('HttpAgentDriver runs mode', () => {
  it('creates an async run, polls progress and completes', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input(),
      {
        baseUrl: server.baseUrl,
        mode: 'runs',
        pollIntervalMs: 50,
        requestTimeoutMs: 2000,
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))

    expect(events).toContainEqual({
      type: 'session_bound',
      externalSessionId: 'session-1',
    })
    expect(events).toContainEqual({
      type: 'progress',
      toolName: 'bash',
      summary: 'Running tests',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Remote answer',
    })
    expect(server.state.polls).toBeGreaterThanOrEqual(2)
  })

  it('maps failed remote runs to HTTP_AGENT_RUN_FAILED', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'fail please' }),
      { baseUrl: server.baseUrl, mode: 'runs', pollIntervalMs: 50 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HTTP_AGENT_RUN_FAILED',
      message: 'remote exploded',
    })
  })

  it('cancels polling and posts the remote cancel endpoint', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input({ prompt: 'kill it' }),
      { baseUrl: server.baseUrl, mode: 'runs', pollIntervalMs: 50 },
      (event) => events.push(event),
    )
    await waitFor(() =>
      server.state.requests.some((entry) => entry.path === '/v1/runs/run-kill'),
    )
    await handle.cancel()
    await waitFor(() => server.state.cancels === 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.some(settled)).toBe(false)
  })
})

describe('HttpAgentDriver network failure formatting', () => {
  const jsonResponse = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

  it('formats webhook request failures with the POST path', async () => {
    const events: NormalizedEvent[] = []
    const driver = new HttpAgentDriver({
      fetchImpl: (async () => {
        throw new Error('EPERM: Was there a typo in the url or port?')
      }) as unknown as typeof fetch,
    })
    await driver.startRun(
      input(),
      {
        baseUrl: 'https://agent.example.test',
        mode: 'webhook',
        requestPath: '/custom/ask',
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HTTP_AGENT_REQUEST_FAILED',
      message: 'POST /custom/ask failed: network access denied (EPERM/EACCES)',
    })
  })

  it('formats runs poll failures with the GET poll path after creation', async () => {
    let calls = 0
    const cause = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    })
    const fetchError = new TypeError('fetch failed')
    ;(fetchError as TypeError & { cause?: unknown }).cause = cause
    const events: NormalizedEvent[] = []
    const driver = new HttpAgentDriver({
      fetchImpl: (async () => {
        calls += 1
        if (calls === 1) {
          return jsonResponse({ runId: 'run-1', status: 'running' })
        }
        throw fetchError
      }) as unknown as typeof fetch,
    })
    await driver.startRun(
      input(),
      {
        baseUrl: 'https://agent.example.test',
        mode: 'runs',
        runsPath: '/v1/runs',
        pollIntervalMs: 50,
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HTTP_AGENT_REQUEST_FAILED',
      message:
        'GET /v1/runs/run-1 failed: connection refused (is the agent server running?)',
    })
    expect(calls).toBe(2)
  })

  it('formats openai-chat request failures with the POST chat path', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    })
    const fetchError = new TypeError('fetch failed')
    ;(fetchError as TypeError & { cause?: unknown }).cause = cause
    const events: NormalizedEvent[] = []
    const driver = new HttpAgentDriver({
      fetchImpl: (async () => {
        throw fetchError
      }) as unknown as typeof fetch,
    })
    await driver.startRun(
      input(),
      { baseUrl: 'https://agent.example.test', mode: 'openai-chat' },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HTTP_AGENT_REQUEST_FAILED',
      message:
        'POST /chat/completions failed: connection refused (is the agent server running?)',
    })
  })
})

describe('HttpAgentDriver openai-chat mode', () => {
  it('posts an OpenAI-compatible chat completion', async () => {
    const server = await startServer()
    const driver = new HttpAgentDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'hi openclaw', externalSessionId: 'conversation-1' }),
      {
        baseUrl: `${server.baseUrl}/v1`,
        mode: 'openai-chat',
        model: 'openclaw-model',
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Chat answer',
    })
    const request = server.state.requests.find(
      (entry) => entry.path === '/v1/chat/completions',
    )
    expect(JSON.parse(request?.body ?? '{}')).toEqual({
      model: 'openclaw-model',
      messages: [{ role: 'user', content: 'hi openclaw' }],
      user: 'conversation-1',
    })
  })
})
