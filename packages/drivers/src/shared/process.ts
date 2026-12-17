import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { DriverError } from '@any-agent-alexa/core'

/**
 * Validates a workspace path before spawning an agent. Fail-closed: a missing
 * or non-directory cwd never reaches `spawn`.
 */
export function ensureWorkspaceDirectory(cwd: string | undefined): void {
  if (cwd === undefined) {
    return
  }
  try {
    if (!statSync(cwd).isDirectory()) {
      throw new DriverError(
        'INVALID_WORKSPACE_PATH',
        `Workspace path is not a directory: ${cwd}`,
      )
    }
  } catch (error) {
    if (error instanceof DriverError) {
      throw error
    }
    throw new DriverError(
      'INVALID_WORKSPACE_PATH',
      `Workspace path does not exist or is not readable: ${cwd}`,
    )
  }
}

/**
 * Builds the environment for a driver subprocess. Bridge-internal variables
 * are removed and only the explicitly configured `driverConfig.env` entries
 * are merged on top of the inherited environment.
 */
export function buildSpawnEnv(
  configured?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['ANY_AGENT_ALEXA_CONFIG']
  delete env['ALLOWED_ALEXA_USER_IDS']
  delete env['ALEXA_APP_ID']
  if (configured !== undefined && process.platform === 'win32') {
    // Windows environment names are case-insensitive; drop inherited variants
    // so a configured entry such as AGY_CLI_DISABLE_AUTO_UPDATE cannot be
    // shadowed by a differently-cased duplicate.
    const configuredNames = new Set(
      Object.keys(configured).map((key) => key.toLowerCase()),
    )
    for (const key of Object.keys(env)) {
      if (configuredNames.has(key.toLowerCase())) {
        delete env[key]
      }
    }
  }
  return { ...env, ...(configured ?? {}) }
}

export function readEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key]
  if (direct !== undefined || platform !== 'win32') {
    return direct
  }
  const target = key.toLowerCase()
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() === target && value !== undefined) {
      return value
    }
  }
  return undefined
}

const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD'

function windowsExecutableExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = readEnvValue(env, 'PATHEXT', 'win32') ?? DEFAULT_WINDOWS_PATHEXT
  const extensions = raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((extension) =>
      extension.startsWith('.') ? extension : `.${extension}`,
    )
  return extensions.length > 0 ? extensions : DEFAULT_WINDOWS_PATHEXT.split(';')
}

export function isExecutableAvailable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const candidates: string[] = []
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    candidates.push(command)
  } else {
    const pathValue = readEnvValue(env, 'PATH', platform) ?? ''
    const pathDelimiter = platform === 'win32' ? ';' : ':'
    const commandHasExtension = /\.[^./\\]+$/.test(command)
    for (const directory of pathValue.split(pathDelimiter)) {
      if (directory === '') {
        continue
      }
      const candidate = join(directory, command)
      if (platform !== 'win32' || commandHasExtension) {
        candidates.push(candidate)
      }
      if (platform === 'win32') {
        for (const extension of windowsExecutableExtensions(env)) {
          for (const variant of new Set([
            extension,
            extension.toLowerCase(),
            extension.toUpperCase(),
          ])) {
            candidates.push(`${candidate}${variant}`)
          }
        }
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate)
      if (!stat.isFile()) {
        continue
      }
      if (platform !== 'win32') {
        accessSync(candidate, constants.X_OK)
      }
      return true
    } catch {
      // Keep looking.
    }
  }
  return false
}

export interface TerminateOptions {
  graceMs?: number
  signal?: NodeJS.Signals
}

/**
 * Graceful, idempotent child-process termination: signal -> wait -> SIGKILL.
 */
export async function terminateChild(
  child: ChildProcess,
  options: TerminateOptions = {},
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return
  }

  const graceMs = options.graceMs ?? 3000
  const signal = options.signal ?? 'SIGTERM'

  await new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) {
        return
      }
      done = true
      clearTimeout(killTimer)
      resolve()
    }

    child.once('exit', finish)

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }
      finish()
    }, graceMs)
    killTimer.unref?.()

    try {
      child.kill(signal)
    } catch {
      finish()
    }
  })
}

export function tail(input: string, maxChars = 500): string {
  return input.length <= maxChars ? input : input.slice(input.length - maxChars)
}

export function getJsonPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined || path === '') {
    return undefined
  }
  let current: unknown = value
  for (const segment of path.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current)
    ) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}
