import { spawn } from 'node:child_process'
import { z } from 'zod'
import {
  DriverError,
  type AgentCapabilities,
  type AgentDriver,
  type HealthcheckResult,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '@any-agent-alexa/core'
import {
  buildSpawnEnv,
  ensureWorkspaceDirectory,
  getJsonPath,
  isExecutableAvailable,
  tail,
  terminateChild,
} from '../shared/index.js'

export const GenericCliConfigSchema = z
  .object({
    command: z.string().min(1),
    argsTemplate: z.array(z.string()).min(1),
    resumeArgsTemplate: z.array(z.string()).optional(),
    outputMode: z.enum(['text', 'json']).default('text'),
    jsonResultPath: z.string().min(1).optional(),
    jsonSessionIdPath: z.string().min(1).optional(),
    env: z.record(z.string()).optional(),
    healthcheckArgs: z.array(z.string()).optional(),
  })
  .superRefine((config, ctx) => {
    if (!config.argsTemplate.some((arg) => arg.includes('{{prompt}}'))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['argsTemplate'],
        message: 'argsTemplate MUST contain "{{prompt}}" in one of its items',
      })
    }
  })

export type GenericCliConfig = z.infer<typeof GenericCliConfigSchema>

const MAX_BUFFER_BYTES = 2 * 1024 * 1024

function appendCapped(current: string, chunk: Buffer): string {
  if (current.length >= MAX_BUFFER_BYTES) {
    return current
  }
  const next = current + chunk.toString('utf8')
  return next.length > MAX_BUFFER_BYTES ? next.slice(0, MAX_BUFFER_BYTES) : next
}

function substitute(template: string[], input: RunInput): string[] {
  const values: Record<string, string> = {
    prompt: input.prompt,
    cwd: input.cwd ?? process.cwd(),
    sessionId: input.externalSessionId ?? '',
    securityMode: input.securityMode,
  }
  // Single pass: placeholders contained in the user prompt must never be
  // expanded with internal cwd/session values.
  return template.map((item) =>
    item.replace(
      /\{\{(prompt|cwd|sessionId|securityMode)\}\}/g,
      (_match, key: string) => {
        return values[key] ?? ''
      },
    ),
  )
}

function tryParseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (trimmed === '') {
    return undefined
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = trimmed.split(/\r?\n/)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim() ?? ''
      if (line === '') {
        continue
      }
      try {
        return JSON.parse(line)
      } catch {
        // Try the previous line.
      }
    }
    return undefined
  }
}

/**
 * Declarative CLI driver. Arguments are substituted per array element and
 * spawned with `shell: false`, so voice prompts containing shell metacharacters
 * are always passed literally.
 */
export class GenericCliDriver implements AgentDriver {
  readonly kind = 'generic-cli'
  readonly capabilities: AgentCapabilities

  constructor(options: { config?: Record<string, unknown> } = {}) {
    const parsed =
      options.config !== undefined
        ? GenericCliConfigSchema.safeParse(options.config)
        : null
    const resumeSession =
      parsed !== null &&
      parsed.success &&
      parsed.data.resumeArgsTemplate !== undefined
    this.capabilities = {
      streaming: false,
      resumeSession,
      cancel: true,
      readOnlyFlag: false,
      approvalGate: false,
    }
  }

  async healthcheck(
    rawConfig: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = GenericCliConfigSchema.safeParse(rawConfig)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const config = parsed.data

    if (config.healthcheckArgs === undefined) {
      return isExecutableAvailable(config.command)
        ? { ok: true, detail: `Found executable: ${config.command}` }
        : {
            ok: false,
            detail: `Executable not found or not executable: ${config.command}`,
          }
    }

    return await new Promise<HealthcheckResult>((resolveResult) => {
      let settled = false
      let stderr = ''
      let child
      try {
        child = spawn(config.command, config.healthcheckArgs ?? [], {
          shell: false,
          env: buildSpawnEnv(config.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolveResult({ ok: false, detail: (error as Error).message })
        return
      }
      const finish = (result: HealthcheckResult): void => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolveResult(result)
        }
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({
          ok: false,
          detail: 'generic-cli healthcheck timed out (3000 ms)',
        })
      }, 3000)
      timer.unref?.()
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        finish({ ok: false, detail: error.message })
      })
      child.on('close', (code) => {
        finish(
          code === 0
            ? { ok: true, detail: `${config.command} healthcheck exited 0` }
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
    const config = GenericCliConfigSchema.parse(rawConfig)
    ensureWorkspaceDirectory(input.cwd)

    const template =
      input.externalSessionId !== undefined &&
      config.resumeArgsTemplate !== undefined
        ? config.resumeArgsTemplate
        : config.argsTemplate
    const args = substitute(template, input)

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
        'GENERIC_CLI_START_FAILED',
        `Failed to spawn "${config.command}": ${(error as Error).message}`,
      )
    }

    let settled = false
    let cancelled = false
    let stdout = ''
    let stderr = ''

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
    }

    const settle = (): void => {
      settled = true
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk)
    })

    child.on('error', (error) => {
      emitOnce({
        type: 'error',
        code: 'GENERIC_CLI_SPAWN_ERROR',
        message: `Failed to start "${config.command}": ${error.message}`,
        recoverable: false,
      })
      settle()
    })

    child.on('close', (code) => {
      if (settled || cancelled) {
        return
      }
      if (code === 0) {
        if (config.outputMode === 'text') {
          emitOnce({ type: 'completed', rawText: stdout.trim() })
          settle()
          return
        }

        const payload = tryParseJsonOutput(stdout)
        if (payload === undefined) {
          emitOnce({
            type: 'error',
            code: 'GENERIC_CLI_INVALID_JSON',
            message: 'generic-cli output was not valid JSON',
            recoverable: false,
          })
          settle()
          return
        }

        const sessionId = getJsonPath(payload, config.jsonSessionIdPath)
        if (typeof sessionId === 'string' && sessionId !== '') {
          emitOnce({ type: 'session_bound', externalSessionId: sessionId })
        }
        const result = getJsonPath(payload, config.jsonResultPath)
        let rawText: string
        if (typeof result === 'string') {
          rawText = result
        } else if (result !== undefined) {
          rawText = JSON.stringify(result)
        } else {
          rawText = JSON.stringify(payload)
        }
        emitOnce({ type: 'completed', rawText })
        settle()
        return
      }

      emitOnce({
        type: 'error',
        code: `GENERIC_CLI_EXIT_${code === null ? 'SIGNAL' : String(code)}`,
        message:
          tail(stderr, 500) || `generic-cli exited with code ${String(code)}`,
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
