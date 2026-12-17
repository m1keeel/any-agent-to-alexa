import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DriverError } from '@any-agent-alexa/core'
import { buildSpawnEnv, isExecutableAvailable } from '../shared/index.js'

export interface AntigravityVersion {
  major: number
  minor: number
  patch: number
}

/** Minimum `agy` release that exposes stable host `agy acp` sessions. */
export const ANTIGRAVITY_MINIMUM_VERSION: AntigravityVersion = {
  major: 1,
  minor: 5,
  patch: 5,
}

export interface AntigravityVersionDetectionResult {
  ok: boolean
  code?:
    | 'ANTIGRAVITY_BINARY_NOT_FOUND'
    | 'ANTIGRAVITY_VERSION_UNSUPPORTED'
    | 'ANTIGRAVITY_VERSION_DETECTION_FAILED'
  message?: string
  version?: string
  parsed?: AntigravityVersion
}

export interface DetectAntigravityVersionOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  platform?: NodeJS.Platform
}

export function parseAntigravityVersion(
  output: string,
): AntigravityVersion | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output)
  if (match === null) {
    return null
  }
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    return null
  }
  return { major, minor, patch }
}

export function compareAntigravityVersions(
  a: AntigravityVersion,
  b: AntigravityVersion,
): number {
  if (a.major !== b.major) {
    return a.major - b.major
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor
  }
  return a.patch - b.patch
}

export function isSupportedAntigravityVersion(
  version: AntigravityVersion,
): boolean {
  return compareAntigravityVersions(version, ANTIGRAVITY_MINIMUM_VERSION) >= 0
}

function readEnvValue(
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

/**
 * Resolves the Antigravity executable from an explicit path or PATH first,
 * then standard install locations.
 */
export function resolveAntigravityBinary(
  configuredBinary: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const lookupEnv: NodeJS.ProcessEnv =
    Object.keys(env).length === 0 ? process.env : { ...process.env, ...env }
  if (isExecutableAvailable(configuredBinary, lookupEnv, platform)) {
    return configuredBinary
  }
  const candidates =
    platform === 'win32'
      ? (() => {
          const inheritedLocalAppData = readEnvValue(
            lookupEnv,
            'LOCALAPPDATA',
            platform,
          )
          const localAppData =
            inheritedLocalAppData !== undefined && inheritedLocalAppData !== ''
              ? inheritedLocalAppData
              : join(homeDir, 'AppData', 'Local')
          return [
            join(localAppData, 'agy', 'bin', 'agy.exe'),
            join(homeDir, '.gemini', 'bin', 'agy.exe'),
            join(homeDir, '.local', 'bin', 'agy.exe'),
          ]
        })()
      : [
          join(homeDir, '.local', 'bin', 'agy'),
          join(homeDir, '.gemini', 'bin', 'agy'),
        ]
  for (const candidate of candidates) {
    if (isExecutableAvailable(candidate, lookupEnv, platform)) {
      return candidate
    }
  }
  return configuredBinary
}

/**
 * Builds the child environment for every `agy` invocation. The auto-updater is
 * disabled so probes and turns never mutate the binary mid-run.
 */
export function buildAntigravityEnv(
  configured?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const merged = buildSpawnEnv(configured)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE') {
        delete env[key]
      }
    }
  }
  env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true'
  return env
}

export async function detectAntigravityVersion(
  binary: string,
  options: DetectAntigravityVersionOptions = {},
): Promise<AntigravityVersionDetectionResult> {
  const platform = options.platform ?? process.platform
  const spawnEnv = buildAntigravityEnv(options.env, platform)
  if (!isExecutableAvailable(binary, spawnEnv, platform)) {
    return {
      ok: false,
      code: 'ANTIGRAVITY_BINARY_NOT_FOUND',
      message: `Antigravity binary not found or not executable: ${binary}`,
    }
  }

  const timeoutMs = options.timeoutMs ?? 3000
  return await new Promise<AntigravityVersionDetectionResult>(
    (resolveResult) => {
      let settled = false
      let stdout = ''
      let stderr = ''
      let child
      try {
        child = spawn(binary, ['--version'], {
          shell: false,
          env: spawnEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolveResult({
          ok: false,
          code: 'ANTIGRAVITY_BINARY_NOT_FOUND',
          message: (error as Error).message,
        })
        return
      }

      const finish = (result: AntigravityVersionDetectionResult): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolveResult(result)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({
          ok: false,
          code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
          message: `agy --version timed out after ${timeoutMs} ms`,
        })
      }, timeoutMs)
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
          code: 'ANTIGRAVITY_BINARY_NOT_FOUND',
          message: error.message,
        })
      })
      child.on('close', (code) => {
        if (code !== 0) {
          finish({
            ok: false,
            code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
            message:
              stderr.trim() || `agy --version exited with code ${String(code)}`,
          })
          return
        }
        const parsed = parseAntigravityVersion(`${stdout}\n${stderr}`)
        if (parsed === null) {
          finish({
            ok: false,
            code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
            message:
              'Could not parse the Antigravity version from agy --version',
          })
          return
        }
        const version = `${parsed.major}.${parsed.minor}.${parsed.patch}`
        if (!isSupportedAntigravityVersion(parsed)) {
          finish({
            ok: false,
            code: 'ANTIGRAVITY_VERSION_UNSUPPORTED',
            version,
            parsed,
            message: `Antigravity ${version} is below the required ${ANTIGRAVITY_MINIMUM_VERSION.major}.${ANTIGRAVITY_MINIMUM_VERSION.minor}.${ANTIGRAVITY_MINIMUM_VERSION.patch}`,
          })
          return
        }
        finish({ ok: true, version, parsed })
      })
    },
  )
}

export async function assertAntigravityVersion(
  binary: string,
  options: DetectAntigravityVersionOptions = {},
): Promise<{ version: string; parsed: AntigravityVersion }> {
  const result = await detectAntigravityVersion(binary, options)
  if (!result.ok) {
    throw new DriverError(
      result.code ?? 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
      result.message ?? 'Antigravity version detection failed',
    )
  }
  return {
    version: result.version ?? '1.5.5',
    parsed: result.parsed ?? ANTIGRAVITY_MINIMUM_VERSION,
  }
}
