import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ChildProcess } from 'node:child_process'
import { buildSpawnEnv, tail, terminateChild } from '../shared/index.js'
import { PACKAGE_VERSION } from '../version.js'

export interface AcpHandshakeOptions {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}

export interface AcpHandshakeResult {
  ok: boolean
  detail: string
  protocolVersion?: number
  agentInfo?: {
    name?: string
    version?: string
  }
  agentCapabilities?: Record<string, unknown>
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

/**
 * Bounded ACP `initialize` handshake used by healthchecks. It never uses a
 * shell and always terminates the child process before resolving.
 */
export async function initializeAcp(
  options: AcpHandshakeOptions,
): Promise<AcpHandshakeResult> {
  const timeoutMs = options.timeoutMs ?? 3000
  let child: ChildProcess
  try {
    child = spawn(options.command, options.args ?? [], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      shell: false,
      env: buildSpawnEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    return {
      ok: false,
      detail: `Cannot spawn "${options.command} acp": ${(error as Error).message}`,
    }
  }

  return await new Promise<AcpHandshakeResult>((resolveResult) => {
    let settled = false
    let stderr = ''
    let lines: ReturnType<typeof createInterface> | undefined

    const finish = (result: AcpHandshakeResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      lines?.close()
      void terminateChild(child, { graceMs: 500 }).finally(() =>
        resolveResult(result),
      )
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        detail: `ACP initialize handshake timed out after ${timeoutMs} ms`,
      })
    }, timeoutMs)
    timer.unref?.()

    child.on('error', (error) => {
      finish({
        ok: false,
        detail: `Cannot start "${options.command} acp": ${error.message}`,
      })
    })
    child.on('close', (code) => {
      if (!settled) {
        finish({
          ok: false,
          detail:
            tail(stderr, 500) ||
            `ACP process exited with code ${String(code)} before initialize`,
        })
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString('utf8'), 500)
    })
    child.stdin?.on('error', () => {
      // The close/error handlers report the failure.
    })

    if (child.stdout !== null) {
      lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed === '') {
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          return
        }
        const message = asRecord(parsed)
        if (message === null || message['id'] !== 1) {
          return
        }
        const error = asRecord(message['error'])
        if (error !== null) {
          const code =
            typeof error['code'] === 'number' ? error['code'] : -32603
          finish({
            ok: false,
            detail:
              typeof error['message'] === 'string'
                ? `ACP initialize failed (${code}): ${error['message']}`
                : `ACP initialize failed (${code})`,
          })
          return
        }
        const result = asRecord(message['result'])
        if (result === null) {
          finish({
            ok: false,
            detail: 'ACP initialize response did not include a result',
          })
          return
        }
        const protocolVersion =
          typeof result['protocolVersion'] === 'number'
            ? result['protocolVersion']
            : undefined
        const rawAgentInfo = asRecord(result['agentInfo'])
        const agentInfo =
          rawAgentInfo !== null
            ? {
                ...(typeof rawAgentInfo['name'] === 'string'
                  ? { name: rawAgentInfo['name'] }
                  : {}),
                ...(typeof rawAgentInfo['version'] === 'string'
                  ? { version: rawAgentInfo['version'] }
                  : {}),
              }
            : undefined
        const agentCapabilities = asRecord(result['agentCapabilities'])
        finish({
          ok: true,
          detail: 'ACP initialize handshake succeeded',
          ...(protocolVersion !== undefined ? { protocolVersion } : {}),
          ...(agentInfo !== undefined ? { agentInfo } : {}),
          ...(agentCapabilities !== null
            ? { agentCapabilities: agentCapabilities }
            : {}),
        })
      })
    }

    if (child.stdin === null || child.stdin.destroyed) {
      finish({ ok: false, detail: 'ACP process stdin is not available' })
      return
    }
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: {
            name: 'any-agent-to-alexa',
            version: PACKAGE_VERSION,
          },
        },
      })}\n`,
    )
  })
}
