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
  type SecurityMode,
} from '@any-agent-alexa/core'
import {
  AcpDriver,
  AcpMcpServerSchema,
  hasAcpCapability,
} from '../acp/index.js'
import { initializeAcp, type AcpHandshakeResult } from '../acp/handshake.js'
import { rejectLegacyPauseOnWriteKey } from '../shared/index.js'
import {
  buildAntigravityEnv,
  detectAntigravityVersion,
  resolveAntigravityBinary,
  type AntigravityVersionDetectionResult,
} from './version.js'

export const AntigravityEffortSchema = z.enum([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

export const AntigravityConfigSchema = rejectLegacyPauseOnWriteKey(
  z.object({
    agyBinary: z.string().min(1).default('agy'),
    model: z.string().min(1).optional(),
    effort: AntigravityEffortSchema.optional(),
    sandbox: z.boolean().default(false),
    agent: z.string().min(1).optional(),
    addDirs: z.array(z.string().min(1)).default([]),
    env: z.record(z.string(), z.string()).optional(),
    acpInitTimeoutMs: z.number().int().positive().default(15000),
    requireMidRunPin: z.boolean().default(false),
    keepAliveMs: z.number().int().min(0).max(600000).default(120000),
    mcpServers: z.array(AcpMcpServerSchema).default([]),
  }),
)

export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>

export interface AntigravityDriverOptions {
  detectVersion?: (
    binary: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<AntigravityVersionDetectionResult>
  resolveBinary?: (configuredBinary: string) => string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
}

export interface AntigravityInspection {
  ok: boolean
  transport: 'acp'
  binary: string
  version?: string
  code?: string
  message?: string
}

function detailFromDetection(
  result: AntigravityVersionDetectionResult,
): string {
  return `${result.code ?? 'ANTIGRAVITY_VERSION_DETECTION_FAILED'}: ${
    result.message ?? 'Antigravity version detection failed'
  }`
}

export function buildAntigravityAcpArgs(
  securityMode: SecurityMode,
  config: AntigravityConfig,
): string[] {
  const args: string[] = ['acp']
  if (securityMode === 'auto') {
    args.push('--dangerously-skip-permissions')
  }
  if (config.sandbox) {
    args.push('--sandbox')
  }
  if (config.agent !== undefined) {
    args.push('--agent', config.agent)
  }
  for (const dir of config.addDirs) {
    args.push('--add-dir', dir)
  }
  return args
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function antigravityHandshakeFailure(
  handshake: AcpHandshakeResult,
): string | null {
  if (!handshake.ok) {
    return `Antigravity ACP initialize failed: ${handshake.detail}`
  }
  if (handshake.protocolVersion !== 1) {
    return `Antigravity ACP compatibility check failed: expected protocolVersion 1, got ${String(handshake.protocolVersion)}`
  }
  if (handshake.agentInfo?.name !== 'Antigravity ACP Server') {
    return `Antigravity ACP compatibility check failed: expected agentInfo.name "Antigravity ACP Server", got ${JSON.stringify(handshake.agentInfo?.name ?? null)}`
  }
  if (handshake.agentCapabilities?.['loadSession'] !== true) {
    return 'Antigravity ACP compatibility check failed: expected agentCapabilities.loadSession to be true'
  }
  const sessionCapabilities = asRecord(
    handshake.agentCapabilities?.['sessionCapabilities'],
  )
  if (!hasAcpCapability(sessionCapabilities?.['resume'])) {
    return 'Antigravity ACP compatibility check failed: expected sessionCapabilities.resume capability'
  }
  return null
}

export function isCompatibleAntigravityAcpHandshake(
  handshake: AcpHandshakeResult,
): boolean {
  return antigravityHandshakeFailure(handshake) === null
}

export class AntigravityDriver implements AgentDriver {
  readonly kind = 'antigravity'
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
  ) => Promise<AntigravityVersionDetectionResult>
  private readonly resolveBinary: (configuredBinary: string) => string
  private readonly baseEnv: NodeJS.ProcessEnv | undefined
  private readonly platform: NodeJS.Platform
  private readonly acpDriver = new AcpDriver()

  constructor(options: AntigravityDriverOptions = {}) {
    this.baseEnv = options.env
    this.platform = options.platform ?? process.platform
    this.detectVersion =
      options.detectVersion ??
      ((binary: string, env?: NodeJS.ProcessEnv) =>
        detectAntigravityVersion(binary, {
          ...(env !== undefined ? { env } : {}),
          platform: this.platform,
        }))
    this.resolveBinary =
      options.resolveBinary ??
      ((configuredBinary: string) =>
        resolveAntigravityBinary(
          configuredBinary,
          options.env,
          options.homeDir ?? homedir(),
          this.platform,
        ))
  }

  private mergedEnv(config: AntigravityConfig): NodeJS.ProcessEnv | undefined {
    if (this.baseEnv === undefined) {
      return config.env
    }
    if (config.env === undefined) {
      return this.baseEnv
    }
    return { ...this.baseEnv, ...config.env }
  }

  private buildEnv(config: AntigravityConfig): Record<string, string> {
    return buildAntigravityEnv(this.mergedEnv(config), this.platform)
  }

  async inspect(
    rawConfig: Record<string, unknown>,
  ): Promise<AntigravityInspection> {
    const parsed = AntigravityConfigSchema.safeParse(rawConfig)
    if (!parsed.success) {
      return {
        ok: false,
        transport: 'acp',
        binary: 'agy',
        code: 'ANTIGRAVITY_CONFIG_INVALID',
        message: parsed.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          )
          .join('; '),
      }
    }
    const config = parsed.data
    const binary = this.resolveBinary(config.agyBinary)
    const detection = await this.detectVersion(binary, this.mergedEnv(config))
    return {
      ok: detection.ok,
      transport: 'acp',
      binary,
      ...(detection.version !== undefined
        ? { version: detection.version }
        : {}),
      ...(!detection.ok
        ? {
            code: detection.code ?? 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
            message:
              detection.message ?? 'Antigravity version detection failed',
          }
        : {}),
    }
  }

  async healthcheck(
    config: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = AntigravityConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((issue) => issue.message).join('; '),
      }
    }
    const agy = parsed.data
    const binary = this.resolveBinary(agy.agyBinary)
    const detection = await this.detectVersion(binary, this.mergedEnv(agy))
    if (!detection.ok) {
      return { ok: false, detail: detailFromDetection(detection) }
    }
    const handshake = await initializeAcp({
      command: binary,
      args: ['acp', ...(agy.agent !== undefined ? ['--agent', agy.agent] : [])],
      env: this.buildEnv(agy),
      timeoutMs: Math.min(agy.acpInitTimeoutMs, 10000),
    })
    const failure = antigravityHandshakeFailure(handshake)
    if (failure !== null) {
      return { ok: false, detail: failure }
    }
    return {
      ok: true,
      detail: `binary=${binary}, version=${detection.version ?? 'unknown'}, transport=acp; ${handshake.detail}`,
    }
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = AntigravityConfigSchema.parse(rawConfig)
    const binary = this.resolveBinary(config.agyBinary)
    const detection = await this.detectVersion(binary, this.mergedEnv(config))
    if (!detection.ok) {
      throw new DriverError(
        detection.code ?? 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
        detection.message ?? 'Antigravity version detection failed',
      )
    }

    return await this.acpDriver.startRun(
      input,
      {
        command: binary,
        args: buildAntigravityAcpArgs(input.securityMode, config),
        env: this.buildEnv(config),
        initTimeoutMs: config.acpInitTimeoutMs,
        requireMidRunPin: config.requireMidRunPin,
        keepAliveMs: config.keepAliveMs,
        mcpServers: config.mcpServers,
        sessionMode: input.securityMode === 'read-only' ? 'plan' : 'default',
        antigravityDialect: true,
        ...(config.model !== undefined ? { model: config.model } : {}),
        ...(config.effort !== undefined ? { effort: config.effort } : {}),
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

export async function inspectAntigravityConfig(
  rawConfig: Record<string, unknown>,
  options: AntigravityDriverOptions = {},
): Promise<AntigravityInspection> {
  return await new AntigravityDriver(options).inspect(rawConfig)
}

export {
  ANTIGRAVITY_MINIMUM_VERSION,
  assertAntigravityVersion,
  buildAntigravityEnv,
  compareAntigravityVersions,
  detectAntigravityVersion,
  isSupportedAntigravityVersion,
  parseAntigravityVersion,
  resolveAntigravityBinary,
} from './version.js'
export {
  classifyAntigravityNotice,
  classifyAntigravityRpcError,
  type AntigravityErrorClassification,
  type AntigravityErrorCode,
  type AntigravityRpcErrorInput,
} from './errors.js'
export type {
  AntigravityVersion,
  AntigravityVersionDetectionResult,
  DetectAntigravityVersionOptions,
} from './version.js'
