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

export const CodexConfigSchema = z.object({
  command: z.string().min(1).default('codex'),
  model: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  /** Sandbox mode used when securityMode is "auto" or approved "confirm-write". */
  writeSandbox: z
    .enum(['workspace-write', 'danger-full-access'])
    .default('workspace-write'),
  /** Pass --skip-git-repo-check so non-git workspaces do not fail. */
  skipGitRepoCheck: z.boolean().default(true),
  extraArgs: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
})

export type CodexConfig = z.infer<typeof CodexConfigSchema>

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function sanitizedTarget(
  kind: ProgressTargetKind,
  value: unknown,
): { target?: string; targetKind?: ProgressTargetKind } {
  if (typeof value !== 'string' || value.trim() === '') {
    return {}
  }
  const target = sanitizeProgressTarget(kind, value)
  return target === undefined ? {} : { target, targetKind: kind }
}

function firstFileChangeTarget(item: JsonRecord): {
  target?: string
  targetKind?: ProgressTargetKind
} {
  const direct = item['path'] ?? item['file_path'] ?? item['filePath']
  const directTarget = sanitizedTarget('file', direct)
  if (directTarget.target !== undefined) {
    return directTarget
  }
  if (Array.isArray(item['paths'])) {
    for (const candidate of item['paths']) {
      const result = sanitizedTarget('file', candidate)
      if (result.target !== undefined) {
        return result
      }
    }
  }
  if (Array.isArray(item['changes'])) {
    for (const change of item['changes']) {
      const record = asRecord(change)
      if (record === null) {
        continue
      }
      const result = sanitizedTarget(
        'file',
        record['path'] ?? record['file_path'] ?? record['file'],
      )
      if (result.target !== undefined) {
        return result
      }
    }
  }
  return {}
}

function textFromContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    const record = asRecord(block)
    if (record === null) {
      continue
    }
    if (
      (record['type'] === 'text' || record['type'] === 'output_text') &&
      typeof record['text'] === 'string'
    ) {
      parts.push(record['text'])
    }
  }
  return parts.join('')
}

const UNSAFE_CODEX_SANDBOX_ARGS = new Set([
  '--sandbox',
  '-s',
  '--full-auto',
  '--dangerously-bypass-approvals-and-sandbox',
])

function isUnsafeReadOnlyCodexArg(arg: string): boolean {
  const lowered = arg.toLowerCase()
  if (UNSAFE_CODEX_SANDBOX_ARGS.has(lowered)) {
    return true
  }
  return (
    lowered.startsWith('--sandbox=') ||
    lowered.startsWith('-s=') ||
    lowered.startsWith('--ask-for-approval')
  )
}

/** Builds the exact Codex argv. Prompts are always separate argv entries. */
export function buildCodexArgs(
  input: Pick<RunInput, 'prompt' | 'externalSessionId' | 'securityMode'>,
  config: CodexConfig,
): string[] {
  if (input.securityMode === 'read-only') {
    const unsafe = config.extraArgs.find(isUnsafeReadOnlyCodexArg)
    if (unsafe !== undefined) {
      throw new DriverError(
        'CODEX_UNSAFE_EXTRA_ARGS',
        `Codex extraArgs must not override the read-only sandbox: ${unsafe}`,
      )
    }
  }

  // Extra args deliberately come before the security flags so the configured
  // sandbox always wins even in write-capable modes.
  const flags: string[] = [...config.extraArgs]
  flags.push(
    '--sandbox',
    input.securityMode === 'read-only' ? 'read-only' : config.writeSandbox,
  )
  if (config.model !== undefined) {
    flags.push('--model', config.model)
  }
  if (config.profile !== undefined) {
    flags.push('--profile', config.profile)
  }
  if (config.skipGitRepoCheck) {
    flags.push('--skip-git-repo-check')
  }

  if (input.externalSessionId !== undefined) {
    return [
      'exec',
      'resume',
      '--json',
      ...flags,
      input.externalSessionId,
      input.prompt,
    ]
  }
  return ['exec', '--json', ...flags, input.prompt]
}

/**
 * OpenAI Codex CLI headless driver (`codex exec --json`). Parses the JSONL
 * thread/turn/item stream without ever using a shell.
 */
export class CodexDriver implements AgentDriver {
  readonly kind = 'codex'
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
    const parsed = CodexConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const command = parsed.data.command

    return await new Promise<HealthcheckResult>((resolveResult) => {
      let settled = false
      let stdout = ''
      let stderr = ''
      let child
      try {
        child = spawn(command, ['--version'], {
          shell: false,
          env: buildSpawnEnv(parsed.data.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolveResult({
          ok: false,
          detail: `Cannot execute "${command}": ${(error as Error).message}`,
        })
        return
      }

      const finish = (result: HealthcheckResult): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolveResult(result)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ ok: false, detail: 'codex --version timed out (3000 ms)' })
      }, 3000)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        finish({
          ok: false,
          detail: `Cannot execute "${command}": ${error.message}`,
        })
      })
      child.on('close', (code) => {
        finish(
          code === 0
            ? { ok: true, detail: stdout.trim() || 'codex --version exited 0' }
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
    const config = CodexConfigSchema.parse(rawConfig)
    ensureWorkspaceDirectory(input.cwd)

    const args = buildCodexArgs(input, config)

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
        'CODEX_START_FAILED',
        `Failed to spawn "${config.command}": ${(error as Error).message}`,
      )
    }

    let settled = false
    let cancelled = false
    let stderr = ''
    let lastAgentMessage = ''

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
    }
    const settle = (): void => {
      settled = true
    }

    const handleItem = (eventType: string, item: JsonRecord): void => {
      const itemType = asString(item['type'])
      if (itemType === 'command_execution') {
        if (eventType === 'item.started') {
          const progressTarget = sanitizedTarget('command', item['command'])
          emitOnce({
            type: 'progress',
            toolName: 'bash',
            summary:
              typeof item['command'] === 'string'
                ? `Running ${item['command']}`
                : 'Running command',
            ...progressTarget,
          })
        }
        return
      }

      if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
        if (
          eventType === 'item.started' ||
          eventType === 'item.updated' ||
          eventType === 'item.completed'
        ) {
          const tool =
            asString(item['tool']) ?? asString(item['name']) ?? 'tool'
          emitOnce({
            type: 'progress',
            toolName: tool,
            summary: `Using ${tool}`,
          })
        }
        return
      }

      if (itemType === 'file_change' || itemType === 'patch') {
        if (
          eventType === 'item.started' ||
          eventType === 'item.updated' ||
          eventType === 'item.completed'
        ) {
          const progressTarget = firstFileChangeTarget(item)
          emitOnce({
            type: 'progress',
            toolName: 'edit',
            summary: 'Editing files',
            ...progressTarget,
          })
        }
        return
      }

      if (itemType === 'agent_message' || itemType === 'message') {
        if (typeof item['text'] === 'string' && item['text'].trim() !== '') {
          lastAgentMessage = item['text']
        } else {
          const contentText = textFromContent(item['content'])
          if (contentText.trim() !== '') {
            lastAgentMessage = contentText
          }
        }
      }
    }

    if (child.stdout !== null) {
      const lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed === '' || settled || cancelled) {
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          // Non-JSON diagnostics are ignored without crashing the stream.
          return
        }
        const event = asRecord(parsed)
        if (event === null) {
          return
        }
        const type = asString(event['type'])

        if (type === 'thread.started') {
          const threadId =
            asString(event['thread_id']) ?? asString(event['threadId'])
          if (threadId !== undefined && threadId !== '') {
            emitOnce({ type: 'session_bound', externalSessionId: threadId })
          }
          return
        }

        if (
          type === 'item.started' ||
          type === 'item.updated' ||
          type === 'item.completed'
        ) {
          const item = asRecord(event['item'])
          if (item !== null) {
            handleItem(type, item)
          }
          return
        }

        if (type === 'turn.completed' || type === 'thread.completed') {
          emitOnce({ type: 'completed', rawText: lastAgentMessage })
          settle()
          return
        }

        if (type === 'turn.failed' || type === 'error') {
          const errorRecord = asRecord(event['error'])
          const message =
            asString(errorRecord?.['message']) ??
            asString(event['message']) ??
            'Codex execution failed'
          emitOnce({
            type: 'error',
            code: 'CODEX_RUN_ERROR',
            message,
            recoverable: false,
          })
          settle()
        }
      })
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString('utf8'), 500)
    })

    child.on('error', (error) => {
      emitOnce({
        type: 'error',
        code: 'CODEX_SPAWN_ERROR',
        message: `Failed to start "${config.command}": ${error.message}`,
        recoverable: false,
      })
      settle()
    })

    child.on('close', (code) => {
      if (settled || cancelled) {
        return
      }
      if (code === 0 && lastAgentMessage !== '') {
        emitOnce({ type: 'completed', rawText: lastAgentMessage })
        settle()
        return
      }
      emitOnce({
        type: 'error',
        code: `CODEX_EXIT_${String(code)}`,
        message: tail(stderr, 500) || `Codex exited with code ${String(code)}`,
        recoverable: false,
      })
      settle()
    })

    let cancelPromise: Promise<void> | null = null
    return {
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
  }
}
