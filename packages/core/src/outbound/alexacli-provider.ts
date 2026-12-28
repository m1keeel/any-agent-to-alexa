import { spawn } from 'node:child_process'
import type { HealthcheckResult } from '../contracts/index.js'
import type {
  AlexaOutboundProvider,
  EchoAskResult,
  EchoCommandOptions,
  EchoDevice,
  EchoSpeakOptions,
} from './contracts.js'

export type AlexacliErrorCode =
  | 'ALEXACLI_NOT_FOUND'
  | 'ALEXACLI_AUTH_EXPIRED'
  | 'ALEXACLI_DEVICE_NOT_FOUND'
  | 'ALEXACLI_TIMEOUT'
  | 'ALEXACLI_INVALID_ARGUMENT'
  | 'ALEXACLI_INVALID_OUTPUT'
  | 'ALEXACLI_FAILED'

export class AlexacliProviderError extends Error {
  readonly code: AlexacliErrorCode

  constructor(code: AlexacliErrorCode, message: string) {
    super(message)
    this.name = 'AlexacliProviderError'
    this.code = code
  }
}

export interface AlexacliProviderOptions {
  binary?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

const MAX_BUFFER_BYTES = 1024 * 1024

function appendCapped(current: string, chunk: Buffer): string {
  if (current.length >= MAX_BUFFER_BYTES) {
    return current
  }
  const next = current + chunk.toString('utf8')
  return next.length > MAX_BUFFER_BYTES ? next.slice(0, MAX_BUFFER_BYTES) : next
}

function scrubSecrets(value: string): string {
  return value
    .replace(/authorization\s*:\s*\S+/gi, 'authorization: [redacted]')
    .replace(/\bbearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9_])["']?(authorization|token|cookie|refresh_token|access_token|id_token|client_secret|password|secret)["']?\s*[=:]\s*["']?[^"'\s,}]+["']?/gi,
      '$1=[redacted]',
    )
    .replace(/\bAt[zn][ar]\|[A-Za-z0-9._~+/=-]+/gi, '[redacted-lwa-token]')
    .replace(/\s+/g, ' ')
    .trim()
}

export function sanitizeTextForAlexacli(text: string): string {
  return text
    .normalize('NFC')
    .replace(/ñ(?=[iIíÍ])/g, 'n')
    .replace(/Ñ(?=[iIíÍ])/g, 'N')
    .replace(/ñ/g, 'ni')
    .replace(/Ñ(?=\p{Lu})/gu, 'NI')
    .replace(/Ñ/g, 'Ni')
    .replace(/[¿¡]/g, '')
    .replace(/[“”«»]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/\u00A0/g, ' ')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const NETWORK_FAILURE_PATTERN =
  /no such host|dial tcp|read tcp|context deadline exceeded|server misbehaving|connection refused|network is unreachable|host is unreachable|no route to host|i\/o timeout|tls handshake timeout|econnrefused|enotfound|etimedout|eai_again|econnreset/i

export function looksLikeNetworkFailure(value: string): boolean {
  return NETWORK_FAILURE_PATTERN.test(value)
}

function looksLikeAuthFailure(value: string): boolean {
  return /\b(auth|authentication|authenticate|cookie|token|session|login|sign[- ]?in|2fa|otp)\b/i.test(
    value,
  )
}

function looksLikeDeviceNotFound(value: string): boolean {
  return /\bdevice\b[^.]{0,80}\b(not found|unknown|no match|does not exist)\b/i.test(
    value,
  )
}

function looksLikeUnknownFlag(value: string): boolean {
  return /(unknown|unrecognized|invalid)\s+(flag|option)|flag provided but not defined|usage:/i.test(
    value,
  )
}

function stripPlainOutput(stdout: string): string {
  return scrubSecrets(stdout)
}

function parseJsonOutput(stdout: string): unknown {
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

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringField(
  item: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

function booleanField(
  item: Record<string, unknown>,
  keys: readonly string[],
): boolean | undefined {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'boolean') {
      return value
    }
  }
  return undefined
}

function parseDevices(payload: unknown): EchoDevice[] {
  const root = record(payload)
  const data = root['data']
  const dataRecord = record(data)
  let candidates: unknown[] = []
  if (Array.isArray(payload)) {
    candidates = payload
  } else if (Array.isArray(root['devices'])) {
    candidates = root['devices']
  } else if (Array.isArray(data)) {
    candidates = data
  } else if (Array.isArray(dataRecord['devices'])) {
    candidates = dataRecord['devices']
  }
  const devices: EchoDevice[] = []
  for (const candidate of candidates) {
    const item = record(candidate)
    const name = stringField(item, [
      'name',
      'deviceName',
      'friendlyName',
      'accountName',
      'displayName',
    ])
    if (name === undefined) {
      continue
    }
    const serialNumber = stringField(item, [
      'serialNumber',
      'serial',
      'deviceSerialNumber',
      'deviceSerial',
    ])
    const deviceType = stringField(item, ['deviceType', 'type'])
    const online = booleanField(item, ['online', 'isOnline'])
    devices.push({
      name,
      ...(serialNumber !== undefined ? { serialNumber } : {}),
      ...(deviceType !== undefined ? { deviceType } : {}),
      ...(online !== undefined ? { online } : {}),
    })
  }
  return devices
}

function parseAskResponse(payload: unknown): string {
  const root = record(payload)
  const nested = record(root['response'])
  const value = stringField(root, [
    'responseText',
    'response',
    'text',
    'message',
  ])
  if (value !== undefined) {
    return value
  }
  const nestedValue = stringField(nested, [
    'text',
    'responseText',
    'response',
    'message',
  ])
  if (nestedValue !== undefined) {
    return nestedValue
  }
  const data = root['data']
  if (typeof data === 'string' && data.trim() !== '') {
    return data.trim()
  }
  const dataRecord = record(data)
  const dataValue = stringField(dataRecord, [
    'responseText',
    'response',
    'text',
    'message',
  ])
  if (dataValue !== undefined) {
    return dataValue
  }
  const dataResponse = record(dataRecord['response'])
  const dataResponseValue = stringField(dataResponse, [
    'text',
    'responseText',
    'message',
  ])
  if (dataResponseValue !== undefined) {
    return dataResponseValue
  }
  return ''
}

const UNCONFIGURED_AUTH_PATTERN =
  /\bnot configured\b|\bnot authenticated\b|\bunauthenticated\b|\bexpired\b|\binvalid\b|\brun\s+['"`]?alexacli auth\b/i

function healthcheckStrings(
  root: Record<string, unknown>,
  data: Record<string, unknown>,
): string[] {
  const values: string[] = []
  for (const source of [root, data]) {
    for (const key of ['message', 'error', 'status', 'detail']) {
      const value = source[key]
      if (typeof value === 'string' && value.trim() !== '') {
        values.push(value.trim())
      }
    }
  }
  return values
}

function firstHealthcheckMessage(
  root: Record<string, unknown>,
  data: Record<string, unknown>,
  fallback: string,
): string {
  const values = healthcheckStrings(root, data)
  return values.length > 0 ? scrubSecrets(values[0] ?? '') : fallback
}

function hasExplicitFalseAuth(
  root: Record<string, unknown>,
  data: Record<string, unknown>,
): boolean {
  for (const source of [root, data]) {
    for (const key of ['authenticated', 'valid', 'configured', 'loggedIn']) {
      if (source[key] === false) {
        return true
      }
    }
  }
  return false
}

/**
 * Adapter for `buddyh/alexa-cli`. Every invocation uses an explicit argument
 * array with `shell: false`, so spoken text and device names are always passed
 * literally.
 */
export class AlexacliOutboundProvider implements AlexaOutboundProvider {
  readonly kind = 'alexacli'
  private readonly binary: string
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv

  constructor(options: AlexacliProviderOptions = {}) {
    this.binary = options.binary ?? 'alexacli'
    this.timeoutMs = options.timeoutMs ?? 15000
    this.env = options.env ?? process.env
  }

  async healthcheck(): Promise<HealthcheckResult> {
    let result: RunResult
    try {
      result = await this.run(['auth', 'status', '--verify', '--json'])
    } catch (error) {
      return {
        ok: false,
        detail: (error as Error).message,
      }
    }

    const output = `${result.stderr}\n${result.stdout}`.trim()
    if (result.exitCode !== 0 && looksLikeUnknownFlag(output)) {
      try {
        result = await this.run(['auth', 'status', '--verify'])
      } catch (error) {
        return {
          ok: false,
          detail: (error as Error).message,
        }
      }
    }

    if (result.exitCode === 0) {
      const payload = parseJsonOutput(result.stdout)
      const root = record(payload)
      const data = record(root['data'])
      if (root['success'] === false || hasExplicitFalseAuth(root, data)) {
        return {
          ok: false,
          detail: firstHealthcheckMessage(
            root,
            data,
            'alexacli is not configured; run "alexacli auth"',
          ),
        }
      }
      const candidates = healthcheckStrings(root, data)
      if (typeof payload === 'string' && payload.trim() !== '') {
        candidates.push(payload.trim())
      }
      if (payload === undefined) {
        const plain = stripPlainOutput(result.stdout)
        if (plain !== '') {
          candidates.push(plain)
        }
      }
      const combined = scrubSecrets(candidates.join(' '))
      if (UNCONFIGURED_AUTH_PATTERN.test(combined)) {
        return {
          ok: false,
          detail:
            combined === ''
              ? 'alexacli is not configured; run "alexacli auth"'
              : combined,
        }
      }
      return { ok: true, detail: 'alexacli authentication is valid' }
    }

    const normalized = scrubSecrets(`${result.stderr}\n${result.stdout}`)
    if (looksLikeNetworkFailure(normalized)) {
      return {
        ok: false,
        detail: `alexacli network/DNS error: ${normalized}`,
      }
    }
    if (looksLikeAuthFailure(normalized)) {
      return {
        ok: false,
        detail: 'alexacli authentication expired; run "alexacli auth"',
      }
    }
    return {
      ok: false,
      detail: normalized === '' ? 'alexacli auth status failed' : normalized,
    }
  }

  async listDevices(): Promise<EchoDevice[]> {
    const result = await this.runOrThrow(['devices', '--json'])
    const payload = parseJsonOutput(result.stdout)
    if (payload === undefined) {
      throw new AlexacliProviderError(
        'ALEXACLI_INVALID_OUTPUT',
        'alexacli devices --json did not return valid JSON',
      )
    }
    return parseDevices(payload)
  }

  async speak(options: EchoSpeakOptions): Promise<void> {
    const text = sanitizeTextForAlexacli(options.text)
    if (text === '') {
      throw new AlexacliProviderError(
        'ALEXACLI_INVALID_ARGUMENT',
        'Cannot speak empty text',
      )
    }
    if (options.announce === true) {
      await this.runOrThrow(['speak', text, '--announce'])
      return
    }
    const device = options.device?.trim()
    if (device === undefined || device === '') {
      throw new AlexacliProviderError(
        'ALEXACLI_INVALID_ARGUMENT',
        'A device is required unless announce mode is used',
      )
    }
    await this.runOrThrow(['speak', text, '-d', device])
  }

  async command(options: EchoCommandOptions): Promise<void> {
    const text = sanitizeTextForAlexacli(options.text)
    if (text === '') {
      throw new AlexacliProviderError(
        'ALEXACLI_INVALID_ARGUMENT',
        'Cannot send an empty command',
      )
    }
    const device = options.device?.trim()
    await this.runOrThrow(
      device !== undefined && device !== ''
        ? ['command', text, '-d', device]
        : ['command', text],
    )
  }

  async ask(options: EchoCommandOptions): Promise<EchoAskResult> {
    const text = sanitizeTextForAlexacli(options.text)
    if (text === '') {
      throw new AlexacliProviderError(
        'ALEXACLI_INVALID_ARGUMENT',
        'Cannot ask an empty question',
      )
    }
    const device = options.device?.trim()
    const args =
      device !== undefined && device !== ''
        ? ['ask', text, '-d', device, '--json']
        : ['ask', text, '--json']
    const result = await this.runOrThrow(args)
    const payload = parseJsonOutput(result.stdout)
    if (payload === undefined) {
      return { responseText: result.stdout.trim() }
    }
    return { responseText: parseAskResponse(payload), raw: payload }
  }

  private async runOrThrow(args: string[]): Promise<RunResult> {
    const result = await this.run(args)
    if (result.exitCode === 0) {
      return result
    }
    const output = scrubSecrets(`${result.stderr}\n${result.stdout}`)
    if (looksLikeNetworkFailure(output)) {
      throw new AlexacliProviderError(
        'ALEXACLI_FAILED',
        `alexacli network/DNS error: ${output}`,
      )
    }
    if (looksLikeAuthFailure(output)) {
      throw new AlexacliProviderError(
        'ALEXACLI_AUTH_EXPIRED',
        'alexacli authentication expired; run "alexacli auth"',
      )
    }
    if (looksLikeDeviceNotFound(output)) {
      throw new AlexacliProviderError(
        'ALEXACLI_DEVICE_NOT_FOUND',
        output === '' ? 'alexacli could not find that device' : output,
      )
    }
    throw new AlexacliProviderError(
      'ALEXACLI_FAILED',
      output === ''
        ? `alexacli exited with code ${String(result.exitCode)}`
        : output,
    )
  }

  private run(args: string[]): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
      let child
      try {
        child = spawn(this.binary, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: this.env,
        })
      } catch (error) {
        reject(this.normalizeSpawnError(error))
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false

      const finish = (result: RunResult): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const fail = (error: Error): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        reject(error)
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, this.timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = appendCapped(stdout, chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = appendCapped(stderr, chunk)
      })
      child.on('error', (error) => {
        fail(this.normalizeSpawnError(error))
      })
      child.on('close', (code, signal) => {
        if (timedOut) {
          fail(
            new AlexacliProviderError(
              'ALEXACLI_TIMEOUT',
              `alexacli timed out after ${String(this.timeoutMs)} ms`,
            ),
          )
          return
        }
        if (signal !== null) {
          fail(
            new AlexacliProviderError(
              'ALEXACLI_FAILED',
              `alexacli was terminated by ${signal}`,
            ),
          )
          return
        }
        finish({ stdout, stderr, exitCode: code ?? 0 })
      })
    })
  }

  private normalizeSpawnError(error: unknown): Error {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return new AlexacliProviderError(
        'ALEXACLI_NOT_FOUND',
        'alexacli binary not found; install buddyh/alexa-cli or configure outbound.alexa.binary',
      )
    }
    return error instanceof Error
      ? error
      : new AlexacliProviderError('ALEXACLI_FAILED', String(error))
  }
}
