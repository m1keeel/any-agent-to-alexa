import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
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
import {
  buildSpawnEnv,
  ensureWorkspaceDirectory,
  tail,
  terminateChild,
} from '../shared/index.js'

export const ClaudeCodeConfigSchema = z.object({
  command: z.string().min(1).default('claude'),
  model: z.string().min(1).optional(),
  extraArgs: z.array(z.string()).default([]),
  autoPermissionMode: z
    .enum(['bypassPermissions', 'acceptEdits', 'dontAsk'])
    .default('bypassPermissions'),
  env: z.record(z.string(), z.string()).optional(),
})

export type ClaudeCodeConfig = z.infer<typeof ClaudeCodeConfigSchema>

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function extractProgressTarget(input: unknown): {
  target?: string
  targetKind?: ProgressTargetKind
} {
  const record = asRecord(input)
  if (record === null) {
    return {}
  }
  const candidates: Array<[ProgressTargetKind, unknown]> = [
    ['file', record['file_path'] ?? record['path']],
    ['command', record['command']],
    ['host', record['url']],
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

interface ClaudeStreamEvent {
  type?: unknown
  subtype?: unknown
  session_id?: unknown
  is_error?: unknown
  result?: unknown
  message?: {
    content?: unknown
  }
}

function asStreamEvent(value: unknown): ClaudeStreamEvent | null {
  return value !== null && typeof value === 'object'
    ? (value as ClaudeStreamEvent)
    : null
}

/**
 * Claude Code headless driver (`claude -p ... --output-format stream-json`).
 * Prompts are passed as explicit argv entries with `shell: false`.
 */
export class ClaudeCodeDriver implements AgentDriver {
  readonly kind = 'claude-code'
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: true,
    approvalGate: false,
  }

  async healthcheck(
    config: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = ClaudeCodeConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }

    return await new Promise<HealthcheckResult>((resolve) => {
      let settled = false
      let stderr = ''
      let child
      try {
        child = spawn(parsed.data.command, ['--version'], {
          shell: false,
          env: buildSpawnEnv(parsed.data.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolve({
          ok: false,
          detail: `Cannot execute "${parsed.data.command}": ${(error as Error).message}`,
        })
        return
      }

      const finish = (result: HealthcheckResult): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ ok: false, detail: 'Timed out running --version (3000 ms)' })
      }, 3000)
      timer.unref?.()

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        finish({
          ok: false,
          detail: `Cannot execute "${parsed.data.command}": ${error.message}`,
        })
      })
      child.on('close', (code) => {
        finish(
          code === 0
            ? { ok: true, detail: 'claude --version exited 0' }
            : {
                ok: false,
                detail: tail(stderr, 500) || `Exited with code ${String(code)}`,
              },
        )
      })
    })
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = ClaudeCodeConfigSchema.parse(rawConfig)
    ensureWorkspaceDirectory(input.cwd)

    const args = [
      '-p',
      input.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
    ]
    if (input.externalSessionId !== undefined) {
      args.push('--resume', input.externalSessionId)
    }
    if (input.securityMode === 'read-only') {
      args.push('--permission-mode', 'plan')
    } else if (input.securityMode === 'auto') {
      args.push('--permission-mode', config.autoPermissionMode)
    }
    if (config.model !== undefined) {
      args.push('--model', config.model)
    }
    args.push(...config.extraArgs)

    let child
    try {
      child = spawn(config.command, args, {
        cwd: input.cwd,
        shell: false,
        env: buildSpawnEnv(config.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      throw new DriverError(
        'CLAUDE_START_FAILED',
        `Failed to spawn "${config.command}": ${(error as Error).message}`,
      )
    }

    let settled = false
    let sessionEmitted = false
    let lastAssistantText = ''
    let stderr = ''
    let cancelled = false

    const settle = (): void => {
      settled = true
    }

    const emitOnce = (event: Parameters<typeof emit>[0]): void => {
      if (settled || cancelled) {
        return
      }
      emit(event)
    }

    if (child.stdout !== null) {
      const lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed === '' || settled) {
          return
        }
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(trimmed)
        } catch {
          // Non-JSON diagnostics are ignored without crashing the stream.
          return
        }
        const event = asStreamEvent(parsedJson)
        if (event === null) {
          return
        }

        if (typeof event.session_id === 'string' && !sessionEmitted) {
          sessionEmitted = true
          emitOnce({
            type: 'session_bound',
            externalSessionId: event.session_id,
          })
        }

        if (event.type === 'assistant') {
          const content = event.message?.content
          if (Array.isArray(content)) {
            for (const item of content) {
              if (item === null || typeof item !== 'object') {
                continue
              }
              const block = item as Record<string, unknown>
              if (block['type'] === 'tool_use') {
                const name =
                  typeof block['name'] === 'string' ? block['name'] : 'tool'
                const progressTarget = extractProgressTarget(block['input'])
                emitOnce({
                  type: 'progress',
                  toolName: name,
                  summary: `Using ${name}`,
                  ...progressTarget,
                })
              } else if (
                block['type'] === 'text' &&
                typeof block['text'] === 'string'
              ) {
                lastAssistantText = block['text']
              }
            }
          }
        }

        if (event.type === 'result') {
          const isError =
            event.is_error === true ||
            (typeof event.subtype === 'string' &&
              event.subtype.startsWith('error'))
          if (isError) {
            emitOnce({
              type: 'error',
              code: 'CLAUDE_RUN_ERROR',
              message:
                typeof event.result === 'string' && event.result !== ''
                  ? event.result
                  : 'Claude execution failed',
              recoverable: false,
            })
            settle()
            return
          }
          const resultText =
            typeof event.result === 'string' && event.result !== ''
              ? event.result
              : lastAssistantText
          emitOnce({ type: 'completed', rawText: resultText })
          settle()
        }
      })
    }

    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = tail(stderr + chunk.toString('utf8'), 500)
      })
    }

    child.on('error', (error) => {
      emitOnce({
        type: 'error',
        code: 'CLAUDE_SPAWN_ERROR',
        message: `Failed to start "${config.command}": ${error.message}`,
        recoverable: false,
      })
      settle()
    })

    child.on('close', (code) => {
      if (settled || cancelled) {
        return
      }
      emitOnce({
        type: 'error',
        code: `CLAUDE_EXIT_${String(code)}`,
        message: `Claude exited with code ${String(code)}. ${stderr}`.trim(),
        recoverable: false,
      })
      settle()
    })

    let cancelPromise: Promise<void> | null = null
    const handle: RunHandle = {
      cancel: async (): Promise<void> => {
        if (cancelPromise !== null) {
          return cancelPromise
        }
        cancelled = true
        cancelPromise = (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            await terminateChild(child)
          }
        })()
        return cancelPromise
      },
    }
    return handle
  }
}
