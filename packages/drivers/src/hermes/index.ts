import { homedir } from 'node:os'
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
import { AcpDriver } from '../acp/index.js'
import { initializeAcp } from '../acp/handshake.js'
import { HttpAgentDriver } from '../http-agent/index.js'
import {
  detectHermesVersion,
  resolveHermesBinary,
  type HermesVersionDetectionResult,
} from './version.js'

export const HermesConfigSchema = z.object({
  /** Hermes executable name or path. Searched in PATH, ~/.local/bin, and $HERMES_HOME/bin. */
  hermesBinary: z.string().min(1).default('hermes'),
  transport: z.enum(['acp', 'http']).default('acp'),
  profile: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  acpInitTimeoutMs: z.number().int().positive().default(15000),
  requireMidRunPin: z.boolean().default(false),
  keepAliveMs: z.number().int().min(0).max(600000).default(120000),
  http: z.record(z.string(), z.unknown()).optional(),
})

export type HermesConfig = z.infer<typeof HermesConfigSchema>

export interface HermesDriverOptions {
  detectVersion?: (
    binary: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<HermesVersionDetectionResult>
  resolveBinary?: (configuredBinary: string) => string
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

export interface HermesInspection {
  ok: boolean
  transport: 'acp' | 'http'
  binary: string
  version?: string
  code?: string
  message?: string
}

function detailFromDetection(result: HermesVersionDetectionResult): string {
  return `${result.code ?? 'HERMES_VERSION_DETECTION_FAILED'}: ${
    result.message ?? 'Hermes version detection failed'
  }`
}

/**
 * Hermes driver following Orca's `HERMES_LAUNCH_SPEC`. The ACP transport is
 * implemented through `AcpDriver` (which normalizes `<tool>: <preview>`
 * titles), while `transport: "http"` delegates to the universal HTTP driver.
 */
export class HermesDriver implements AgentDriver {
  readonly kind = 'hermes'
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: false,
    approvalGate: true,
  }

  private readonly detectVersion: (
    binary: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<HermesVersionDetectionResult>
  private readonly resolveBinary: (configuredBinary: string) => string
  private readonly acpDriver = new AcpDriver()
  private readonly httpDriver: HttpAgentDriver

  constructor(options: HermesDriverOptions = {}) {
    this.detectVersion =
      options.detectVersion ??
      ((binary: string, env?: NodeJS.ProcessEnv) =>
        detectHermesVersion(binary, env !== undefined ? { env } : {}))
    this.resolveBinary =
      options.resolveBinary ??
      ((configuredBinary: string) =>
        resolveHermesBinary(
          configuredBinary,
          options.env,
          options.homeDir ?? homedir(),
        ))
    this.httpDriver = new HttpAgentDriver(
      options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {},
    )
  }

  private acpArgs(config: HermesConfig): string[] {
    return config.profile !== undefined
      ? ['--profile', config.profile, 'acp']
      : ['acp']
  }

  async inspect(rawConfig: Record<string, unknown>): Promise<HermesInspection> {
    const parsed = HermesConfigSchema.safeParse(rawConfig)
    if (!parsed.success) {
      return {
        ok: false,
        transport: 'acp',
        binary: 'hermes',
        code: 'HERMES_CONFIG_INVALID',
        message: parsed.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          )
          .join('; '),
      }
    }
    const config = parsed.data
    if (config.transport === 'http') {
      return {
        ok: true,
        transport: 'http',
        binary: 'http',
        version: 'http',
      }
    }
    const binary = this.resolveBinary(config.hermesBinary)
    const detection = await this.detectVersion(binary, config.env)
    return {
      ok: detection.ok,
      transport: 'acp',
      binary,
      ...(detection.version !== undefined
        ? { version: detection.version }
        : {}),
      ...(!detection.ok
        ? {
            code: detection.code ?? 'HERMES_VERSION_DETECTION_FAILED',
            message: detection.message ?? 'Hermes version detection failed',
          }
        : {}),
    }
  }

  async healthcheck(
    config: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = HermesConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const hermes = parsed.data

    if (hermes.transport === 'http') {
      return await this.httpDriver.healthcheck(hermes.http ?? {})
    }

    const binary = this.resolveBinary(hermes.hermesBinary)
    const detection = await this.detectVersion(binary, hermes.env)
    if (!detection.ok) {
      return { ok: false, detail: detailFromDetection(detection) }
    }
    const handshake = await initializeAcp({
      command: binary,
      args: this.acpArgs(hermes),
      ...(hermes.env !== undefined ? { env: hermes.env } : {}),
      timeoutMs: Math.min(hermes.acpInitTimeoutMs, 5000),
    })
    return {
      ok: handshake.ok,
      detail: `binary=${binary}, version=${detection.version ?? 'unknown'}, transport=acp; ${handshake.detail}`,
    }
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = HermesConfigSchema.parse(rawConfig)

    if (config.transport === 'http') {
      return await this.httpDriver.startRun(input, config.http ?? {}, emit)
    }

    const binary = this.resolveBinary(config.hermesBinary)
    const detection = await this.detectVersion(binary, config.env)
    if (!detection.ok) {
      throw new DriverError(
        detection.code ?? 'HERMES_VERSION_DETECTION_FAILED',
        detection.message ?? 'Hermes version detection failed',
      )
    }

    return await this.acpDriver.startRun(
      input,
      {
        command: binary,
        args: this.acpArgs(config),
        ...(config.env !== undefined ? { env: config.env } : {}),
        initTimeoutMs: config.acpInitTimeoutMs,
        requireMidRunPin: config.requireMidRunPin,
        keepAliveMs: config.keepAliveMs,
      },
      emit,
    )
  }

  async disposeSession(externalSessionId: string): Promise<void> {
    await this.acpDriver.disposeSession(externalSessionId)
  }

  async shutdown(): Promise<void> {
    await this.acpDriver.shutdown()
  }
}

export async function inspectHermesConfig(
  rawConfig: Record<string, unknown>,
  options: HermesDriverOptions = {},
): Promise<HermesInspection> {
  return await new HermesDriver(options).inspect(rawConfig)
}

export {
  HERMES_MINIMUM_VERSION,
  assertHermesVersion,
  compareHermesVersions,
  detectHermesVersion,
  isSupportedHermesVersion,
  parseHermesVersion,
  resolveHermesBinary,
} from './version.js'
export type { HermesVersionDetectionResult } from './version.js'
