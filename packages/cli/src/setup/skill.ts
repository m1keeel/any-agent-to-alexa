import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  AlexaEndpointUrlSchema,
  AlexaPublishingConfigSchema,
  AlexaSslCertificateTypeSchema,
  ConfigError,
  type AlexaPublishingConfig,
  type AlexaSslCertificateType,
} from '@any-agent-alexa/core'
import {
  AskCliSkillPublisher,
  SkillPublisherError,
  deploySkillPackage,
  buildSkillPackageFiles,
  isPlaceholderEndpointUrl,
  type AlexaSkillPublisher,
  type DeploySkillResult,
  type DeploySkillStep,
  type SkillPackageSettings,
  type VendorSummary,
} from '@any-agent-alexa/alexa-skill'
import { isExecutableAvailable } from '@any-agent-alexa/drivers'
import type { CliPaths } from '../commands/common.js'
import type { ConfigStore } from '../config/store.js'
import {
  applyTransaction,
  buildTransactionPlan,
  type ConfigAction,
} from '../config/transaction.js'
import {
  makeSetupState,
  serializeSetupState,
  type SetupState,
} from '../config/setup-state.js'
import type { PromptAdapter } from '../ui/clack.js'
import type { CliIo } from '../ui/output.js'
import {
  cloneRecord,
  packageMatches,
  rawSettings,
  type JsonRecord,
} from './planner.js'
import {
  detectTunnelSuggestion,
  type TunnelDetector,
  type TunnelSuggestion,
} from './tunnel.js'

export type { TunnelDetector } from './tunnel.js'

export const AMAZON_DEVELOPER_CONSOLE_URL = 'https://developer.amazon.com/'

export const ASK_INSTALL_INSTRUCTIONS =
  'Install ask-cli with "npm install -g ask-cli", then re-run this command.'

export type SkillCommandRunner = (
  command: string,
  args: string[],
  options?: { stdio?: 'inherit' | 'ignore'; env?: NodeJS.ProcessEnv },
) => Promise<number>

export type SkillAvailabilityCheck = (
  binary: string,
  env: NodeJS.ProcessEnv,
) => boolean

export type SkillPublisherFactory = (options: {
  binary: string
  profile: string
  env: NodeJS.ProcessEnv
}) => AlexaSkillPublisher

export interface SkillUi {
  info(message: string): void
  success(message: string): void
  warn(message: string): void
}

export interface SkillPublishingRuntime {
  binary: string
  profile: string
  vendorId?: string
  buildPollIntervalMs: number
  buildTimeoutMs: number
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

export function skillUiFor(
  prompt: PromptAdapter | null,
  io: CliIo,
  json: boolean,
): SkillUi {
  if (prompt !== null) {
    return {
      info: (message) => prompt.log.info(message),
      success: (message) => prompt.log.success(message),
      warn: (message) => prompt.log.warn(message),
    }
  }
  return {
    info: (message) => io.err(message),
    success: (message) => (json ? io.err(message) : io.out(message)),
    warn: (message) => io.err(message),
  }
}

export function runForegroundCommand(
  command: string,
  args: string[],
  options: { stdio?: 'inherit' | 'ignore'; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        shell: false,
        stdio: options.stdio === 'inherit' ? 'inherit' : 'ignore',
        env: options.env ?? process.env,
      })
    } catch {
      resolve(1)
      return
    }
    child.on('error', () => resolve(1))
    child.on('close', (code) => resolve(code ?? 1))
  })
}

export const defaultPublisherFactory: SkillPublisherFactory = (options) =>
  new AskCliSkillPublisher(options)

export function resolvePublishingRuntime(
  raw: JsonRecord,
  overrides: { binary?: string; profile?: string } = {},
): SkillPublishingRuntime {
  const alexa = record(raw['alexa'])
  let publishing: AlexaPublishingConfig
  try {
    publishing = AlexaPublishingConfigSchema.parse(record(alexa['publishing']))
  } catch (error) {
    throw new ConfigError(
      'SKILL_PUBLISHING_INVALID',
      `Invalid alexa.publishing config: ${(error as Error).message}`,
    )
  }
  const binary = overrides.binary?.trim() ?? ''
  const profile = overrides.profile?.trim() ?? ''
  return {
    binary: binary !== '' ? binary : publishing.binary,
    profile: profile !== '' ? profile : publishing.profile,
    ...(publishing.vendorId !== undefined
      ? { vendorId: publishing.vendorId }
      : {}),
    buildPollIntervalMs: publishing.buildPollIntervalMs,
    buildTimeoutMs: publishing.buildTimeoutMs,
  }
}

export interface EnsureAskReadyOptions {
  binary: string
  profile: string
  env: NodeJS.ProcessEnv
  prompt: PromptAdapter | null
  interactive: boolean
  yes: boolean
  noBrowser?: boolean
  isAvailable?: SkillAvailabilityCheck
  runCommand?: SkillCommandRunner
  publisherFactory?: SkillPublisherFactory
  ui?: SkillUi
  healthcheckFirst?: boolean
}

export type EnsureAskReadyResult =
  | { ok: true; publisher: AlexaSkillPublisher; vendors: VendorSummary[] }
  | {
      ok: false
      code: string
      message: string
      vendors?: VendorSummary[]
    }

async function readVendors(
  publisher: AlexaSkillPublisher,
  options: EnsureAskReadyOptions,
): Promise<EnsureAskReadyResult> {
  try {
    const vendors = await publisher.listVendors()
    if (vendors.length === 0) {
      return {
        ok: false,
        code: 'AMAZON_TOS_REQUIRED',
        message: `No Amazon developer vendor profile was found. Open ${AMAZON_DEVELOPER_CONSOLE_URL} once to accept the Amazon Developer Services Agreement, then run "aata skill auth" again.`,
      }
    }
    return { ok: true, publisher, vendors }
  } catch (error) {
    if (!(error instanceof SkillPublisherError)) {
      return {
        ok: false,
        code: 'COMMAND_FAILED',
        message: (error as Error).message,
      }
    }
    if (error.code === 'AMAZON_TOS_REQUIRED') {
      return { ok: false, code: error.code, message: error.message }
    }
    if (error.code !== 'ASK_AUTH_REQUIRED') {
      return { ok: false, code: error.code, message: error.message }
    }

    const prompt = options.prompt
    const canPrompt =
      options.interactive && prompt !== null && options.yes !== true
    if (!canPrompt || prompt === null) {
      return {
        ok: false,
        code: error.code,
        message: `${error.message} Run "ask configure --profile ${options.profile}".`,
      }
    }

    const proceed = await prompt.confirm({
      message: `ask-cli authentication is missing or expired. Run "ask configure --profile ${options.profile}" now? Answer "n" when it offers to link an AWS account.`,
      initialValue: true,
    })
    if (proceed !== true) {
      return { ok: false, code: error.code, message: error.message }
    }

    const runCommand = options.runCommand ?? runForegroundCommand
    options.ui?.info(`Running ask configure --profile ${options.profile}`)
    const configureCode = await runCommand(
      options.binary,
      [
        'configure',
        '--profile',
        options.profile,
        ...(options.noBrowser === true ? ['--no-browser'] : []),
      ],
      { stdio: 'inherit', env: options.env },
    )
    if (configureCode !== 0) {
      return {
        ok: false,
        code: 'ASK_AUTH_REQUIRED',
        message: `ask configure did not complete (exit ${String(configureCode)}).`,
      }
    }

    try {
      const vendors = await publisher.listVendors()
      if (vendors.length === 0) {
        return {
          ok: false,
          code: 'AMAZON_TOS_REQUIRED',
          message: `No Amazon developer vendor profile was found. Open ${AMAZON_DEVELOPER_CONSOLE_URL} once to accept the Amazon Developer Services Agreement, then re-run "aata skill auth".`,
        }
      }
      return { ok: true, publisher, vendors }
    } catch (retryError) {
      const retry =
        retryError instanceof SkillPublisherError
          ? {
              code: retryError.code,
              message: retryError.message,
            }
          : {
              code: 'COMMAND_FAILED',
              message: (retryError as Error).message,
            }
      return { ok: false, ...retry }
    }
  }
}

/**
 * Verifies the ask binary and authentication. Installing ask-cli or launching
 * browser login only happens after an explicit interactive confirmation.
 */
export async function ensureAskReady(
  options: EnsureAskReadyOptions,
): Promise<EnsureAskReadyResult> {
  const env = options.env
  const isAvailable = options.isAvailable ?? isExecutableAvailable
  const runCommand = options.runCommand ?? runForegroundCommand
  const prompt = options.prompt
  const canPrompt =
    options.interactive && prompt !== null && options.yes !== true

  if (!isAvailable(options.binary, env)) {
    if (!canPrompt || prompt === null) {
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: `${options.binary} was not found on PATH. ${ASK_INSTALL_INSTRUCTIONS}`,
      }
    }
    if (!isAvailable('npm', env)) {
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: `ask-cli is not installed and npm is not available. ${ASK_INSTALL_INSTRUCTIONS}`,
      }
    }
    const install = await prompt.confirm({
      message:
        'ask-cli is not installed. Install it with "npm install -g ask-cli" now?',
      initialValue: false,
    })
    if (install !== true) {
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: ASK_INSTALL_INSTRUCTIONS,
      }
    }
    options.ui?.info('Installing ask-cli')
    const installCode = await runCommand('npm', ['install', '-g', 'ask-cli'], {
      stdio: 'inherit',
      env,
    })
    if (installCode !== 0) {
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: `npm could not install ask-cli (exit ${String(installCode)}). ${ASK_INSTALL_INSTRUCTIONS}`,
      }
    }
    if (!isAvailable(options.binary, env)) {
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: `ask-cli is still not available on PATH. ${ASK_INSTALL_INSTRUCTIONS}`,
      }
    }
  }

  const publisher = (options.publisherFactory ?? defaultPublisherFactory)({
    binary: options.binary,
    profile: options.profile,
    env,
  })
  if (options.healthcheckFirst === true) {
    const health = await publisher.healthcheck()
    if (!health.ok) {
      const detail = health.detail?.trim()
      return {
        ok: false,
        code: 'ASK_NOT_INSTALLED',
        message: `${options.binary} is not ready${detail !== undefined && detail !== '' ? `: ${detail}` : ''}. ${ASK_INSTALL_INSTRUCTIONS}`,
      }
    }
  }
  return await readVendors(publisher, options)
}

export interface EnsureEndpointOptions {
  endpointUrl?: string
  publicPort: number
  prompt: PromptAdapter | null
  interactive: boolean
  yes: boolean
  env?: NodeJS.ProcessEnv
  detectTunnel?: TunnelDetector
}

export type EnsureEndpointResult =
  | {
      ok: true
      endpointUrl: string
      tunnel?: TunnelSuggestion
      endpointNotice?: string
    }
  | {
      ok: false
      code: 'ENDPOINT_REQUIRED' | 'ENDPOINT_INVALID'
      message: string
    }
  | { ok: false; cancelled: true }

export const PLACEHOLDER_ENDPOINT_MESSAGE =
  'Replace the placeholder endpoint with your public HTTPS URL ending in /alexa.'

export function endpointNormalizationNotice(
  original: string | undefined,
  normalized: string,
): string | undefined {
  if (original === undefined) {
    return undefined
  }
  return original.trim() !== normalized
    ? `Normalized endpoint URL trailing slash: ${normalized}`
    : undefined
}

function endpointInvalidMessage(message: string | undefined): string {
  return /loopback/i.test(message ?? '')
    ? (message ??
        'endpointUrl must be a publicly reachable HTTPS host, not a loopback address')
    : 'The endpoint must be an HTTPS URL ending in /alexa, without credentials, query, or fragment.'
}

function isLoopbackEndpointMessage(message: string | undefined): boolean {
  return /loopback/i.test(message ?? '')
}

type EndpointParseResult =
  | { ok: true; endpointUrl: string }
  | {
      ok: false
      code: 'ENDPOINT_REQUIRED' | 'ENDPOINT_INVALID'
      message: string
    }

function parseEndpoint(value: string): EndpointParseResult {
  if (isPlaceholderEndpointUrl(value)) {
    return {
      ok: false,
      code: 'ENDPOINT_REQUIRED',
      message: PLACEHOLDER_ENDPOINT_MESSAGE,
    }
  }
  const result = AlexaEndpointUrlSchema.safeParse(value.trim())
  if (!result.success) {
    const message = result.error.issues[0]?.message
    return {
      ok: false,
      code: isLoopbackEndpointMessage(message)
        ? 'ENDPOINT_INVALID'
        : 'ENDPOINT_REQUIRED',
      message: endpointInvalidMessage(message),
    }
  }
  return { ok: true, endpointUrl: result.data }
}

export async function ensureEndpointUrl(
  options: EnsureEndpointOptions,
): Promise<EnsureEndpointResult> {
  if (
    options.endpointUrl !== undefined &&
    options.endpointUrl.trim() !== '' &&
    !isPlaceholderEndpointUrl(options.endpointUrl)
  ) {
    const result = parseEndpoint(options.endpointUrl)
    if (!result.ok) {
      return result
    }
    return { ok: true, endpointUrl: result.endpointUrl }
  }

  const env = options.env ?? process.env
  const detectTunnel = options.detectTunnel ?? detectTunnelSuggestion
  const tunnel = await detectTunnel(
    options.publicPort,
    options.env !== undefined ? { env } : {},
  )
  const prompt = options.prompt
  const canPrompt =
    options.interactive && prompt !== null && options.yes !== true

  if (!canPrompt || prompt === null) {
    const hint =
      tunnel.kind === 'tailscale'
        ? `Suggested endpoint: ${tunnel.suggestedEndpointUrl} (start the tunnel with "${tunnel.startCommand}").`
        : `Start a tunnel first: "${tunnel.cloudflareFallbackCommand}" or "${tunnel.tailscaleFallbackCommand}".`
    return {
      ok: false,
      code: 'ENDPOINT_REQUIRED',
      message: `A public HTTPS endpoint ending in /alexa is required. ${hint}`,
    }
  }

  if (tunnel.kind === 'tailscale') {
    prompt.note(
      [
        `Tailscale MagicDNS: ${tunnel.suggestedEndpointUrl}`,
        tunnel.funnelActive
          ? 'Tailscale Funnel is already forwarding to this bridge.'
          : `Start it with: ${tunnel.startCommand}`,
        `Cloudflare fallback: ${tunnel.cloudflareFallbackCommand}`,
      ].join('\n'),
      'Tunnel suggestion',
    )
  } else {
    prompt.note(
      [
        'No Tailscale MagicDNS endpoint was detected.',
        `Start a tunnel first: ${tunnel.cloudflareFallbackCommand}`,
        `Tailscale alternative: ${tunnel.tailscaleFallbackCommand}`,
      ].join('\n'),
      'Tunnel suggestion',
    )
  }

  const suggested =
    tunnel.kind === 'tailscale' ? tunnel.suggestedEndpointUrl : undefined
  const answer = await prompt.text({
    message: 'Public HTTPS endpoint ending in /alexa',
    ...(suggested !== undefined ? { defaultValue: suggested } : {}),
    placeholder: suggested ?? 'https://your-host.example/alexa',
    validate: (value: string) => {
      const effective =
        value.trim() === '' && suggested !== undefined ? suggested : value
      if (effective.trim() === '') {
        return 'The endpoint is required.'
      }
      if (isPlaceholderEndpointUrl(effective)) {
        return PLACEHOLDER_ENDPOINT_MESSAGE
      }
      const parsed = parseEndpoint(effective)
      return parsed.ok ? undefined : parsed.message
    },
  })
  if (answer === null) {
    return { ok: false, cancelled: true }
  }
  const resolvedAnswer =
    answer.trim() === '' && suggested !== undefined ? suggested : answer
  if (isPlaceholderEndpointUrl(resolvedAnswer)) {
    return {
      ok: false,
      code: 'ENDPOINT_REQUIRED',
      message: PLACEHOLDER_ENDPOINT_MESSAGE,
    }
  }
  const parsed = parseEndpoint(resolvedAnswer)
  if (!parsed.ok) {
    return parsed
  }
  const endpointNotice = endpointNormalizationNotice(
    resolvedAnswer,
    parsed.endpointUrl,
  )
  return {
    ok: true,
    endpointUrl: parsed.endpointUrl,
    tunnel,
    ...(endpointNotice !== undefined ? { endpointNotice } : {}),
  }
}

export interface ResolveVendorOptions {
  vendors: VendorSummary[]
  vendorId?: string
  prompt: PromptAdapter | null
  interactive: boolean
  yes: boolean
}

export type ResolveVendorResult =
  | { ok: true; vendorId: string }
  | { ok: false; cancelled: true }
  | {
      ok: false
      code: string
      message: string
      vendors?: VendorSummary[]
    }

export async function resolveVendorForDeploy(
  options: ResolveVendorOptions,
): Promise<ResolveVendorResult> {
  if (options.vendors.length === 0) {
    return {
      ok: false,
      code: 'AMAZON_TOS_REQUIRED',
      message: `No Amazon developer vendor profile was found. Open ${AMAZON_DEVELOPER_CONSOLE_URL} once to accept the Amazon Developer Services Agreement, then run "aata skill auth" again.`,
    }
  }
  if (options.vendorId !== undefined) {
    const match = options.vendors.find(
      (vendor) => vendor.id === options.vendorId,
    )
    if (match === undefined) {
      return {
        ok: false,
        code: 'VENDOR_AMBIGUOUS',
        message: `Vendor ID "${options.vendorId}" was not found. Pass --vendor-id with one of the listed vendors.`,
        vendors: [...options.vendors],
      }
    }
    return { ok: true, vendorId: match.id }
  }
  if (options.vendors.length === 1) {
    return { ok: true, vendorId: options.vendors[0]!.id }
  }

  const prompt = options.prompt
  const canPrompt =
    options.interactive && prompt !== null && options.yes !== true
  if (!canPrompt || prompt === null) {
    return {
      ok: false,
      code: 'VENDOR_AMBIGUOUS',
      message: `Multiple Amazon vendor IDs are available (${options.vendors
        .map((vendor) => vendor.id)
        .join(', ')}). Pass --vendor-id to choose one.`,
      vendors: [...options.vendors],
    }
  }

  const selected = await prompt.select({
    message: 'Amazon developer vendor',
    options: options.vendors.map((vendor) => ({
      value: vendor.id,
      label: `${vendor.name} (${vendor.id})`,
    })),
  })
  if (selected === null) {
    return { ok: false, cancelled: true }
  }
  return { ok: true, vendorId: selected }
}

export interface SkillDeployPreflightOptions {
  draft: JsonRecord
  prompt: PromptAdapter | null
  interactive: boolean
  yes: boolean
  endpointUrl?: string
  sslCertificateType?: AlexaSslCertificateType
  env?: NodeJS.ProcessEnv
  isAvailable?: SkillAvailabilityCheck
  runCommand?: SkillCommandRunner
  publisherFactory?: SkillPublisherFactory
  detectTunnel?: TunnelDetector
  ui: SkillUi
}

export interface PreparedSkillDeploy {
  publisher: AlexaSkillPublisher
  runtime: SkillPublishingRuntime
  endpointUrl: string
  sslCertificateType: AlexaSslCertificateType
  vendorId: string
  candidate: JsonRecord
  settings: SkillPackageSettings
}

export type SkillDeployPreflightResult =
  | { ok: true; prepared: PreparedSkillDeploy }
  | { ok: false; cancelled: true }
  | {
      ok: false
      code: string
      message: string
      vendors?: VendorSummary[]
    }

export async function preflightSkillDeploy(
  options: SkillDeployPreflightOptions,
): Promise<SkillDeployPreflightResult> {
  let runtime: SkillPublishingRuntime
  try {
    runtime = resolvePublishingRuntime(options.draft)
  } catch (error) {
    return {
      ok: false,
      code:
        error instanceof ConfigError ? error.code : 'SKILL_PUBLISHING_INVALID',
      message: (error as Error).message,
    }
  }

  const alexa = record(options.draft['alexa'])
  const publicPort = Number(record(options.draft['server'])['port'] ?? 3456)
  const endpoint = await ensureEndpointUrl({
    ...(options.endpointUrl !== undefined
      ? { endpointUrl: options.endpointUrl }
      : typeof alexa['endpointUrl'] === 'string'
        ? { endpointUrl: alexa['endpointUrl'] }
        : {}),
    publicPort: Number.isFinite(publicPort) ? publicPort : 3456,
    prompt: options.prompt,
    interactive: options.interactive,
    yes: options.yes,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.detectTunnel !== undefined
      ? { detectTunnel: options.detectTunnel }
      : {}),
  })
  if (!endpoint.ok) {
    if ('cancelled' in endpoint) {
      return { ok: false, cancelled: true }
    }
    return {
      ok: false,
      code: endpoint.code,
      message: endpoint.message,
    }
  }

  let sslCertificateType: AlexaSslCertificateType
  try {
    sslCertificateType = resolveSslCertificateType(
      options.sslCertificateType ??
        (typeof alexa['sslCertificateType'] === 'string'
          ? alexa['sslCertificateType']
          : undefined),
    )
  } catch (error) {
    return {
      ok: false,
      code:
        error instanceof ConfigError
          ? error.code
          : 'SKILL_SSL_CERTIFICATE_INVALID',
      message: (error as Error).message,
    }
  }

  const ready = await ensureAskReady({
    binary: runtime.binary,
    profile: runtime.profile,
    env: options.env ?? process.env,
    prompt: options.prompt,
    interactive: options.interactive,
    yes: options.yes,
    ...(options.isAvailable !== undefined
      ? { isAvailable: options.isAvailable }
      : {}),
    ...(options.runCommand !== undefined
      ? { runCommand: options.runCommand }
      : {}),
    ...(options.publisherFactory !== undefined
      ? { publisherFactory: options.publisherFactory }
      : {}),
    ui: options.ui,
  })
  if (!ready.ok) {
    return {
      ok: false,
      code: ready.code,
      message: ready.message,
      ...(ready.vendors !== undefined ? { vendors: ready.vendors } : {}),
    }
  }

  const vendor = await resolveVendorForDeploy({
    vendors: ready.vendors,
    ...(runtime.vendorId !== undefined ? { vendorId: runtime.vendorId } : {}),
    prompt: options.prompt,
    interactive: options.interactive,
    yes: options.yes,
  })
  if (!vendor.ok) {
    if ('cancelled' in vendor) {
      return { ok: false, cancelled: true }
    }
    return {
      ok: false,
      code: vendor.code,
      message: vendor.message,
      ...(vendor.vendors !== undefined ? { vendors: vendor.vendors } : {}),
    }
  }

  const candidate = cloneRecord(options.draft)
  applyEndpointToRaw(candidate, endpoint.endpointUrl)
  applySslCertificateToRaw(candidate, sslCertificateType)
  return {
    ok: true,
    prepared: {
      publisher: ready.publisher,
      runtime,
      endpointUrl: endpoint.endpointUrl,
      sslCertificateType,
      vendorId: vendor.vendorId,
      candidate,
      settings: rawSettings(candidate),
    },
  }
}

export interface ExecuteSkillDeployOptions {
  existingSkillId?: string
  onStep?: (step: DeploySkillStep) => void
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
}

export async function executeSkillDeploy(
  prepared: PreparedSkillDeploy,
  options: ExecuteSkillDeployOptions = {},
): Promise<DeploySkillResult> {
  return deploySkillPackage(prepared.publisher, {
    settings: prepared.settings,
    vendorId: prepared.vendorId,
    ...(options.existingSkillId !== undefined
      ? { existingSkillId: options.existingSkillId }
      : {}),
    buildPollIntervalMs: prepared.runtime.buildPollIntervalMs,
    buildTimeoutMs: prepared.runtime.buildTimeoutMs,
    ...(options.onStep !== undefined ? { onStep: options.onStep } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
}

export function applyEndpointToRaw(raw: JsonRecord, endpointUrl: string): void {
  const alexa = record(raw['alexa'])
  alexa['endpointUrl'] = endpointUrl
  raw['alexa'] = alexa
}

export function applySslCertificateToRaw(
  raw: JsonRecord,
  sslCertificateType: AlexaSslCertificateType,
): void {
  const alexa = record(raw['alexa'])
  alexa['sslCertificateType'] = sslCertificateType
  raw['alexa'] = alexa
}

export function resolveSslCertificateType(
  value: string | undefined,
  fallback: AlexaSslCertificateType = 'Wildcard',
): AlexaSslCertificateType {
  if (value === undefined) {
    return fallback
  }
  const result = AlexaSslCertificateTypeSchema.safeParse(value)
  if (!result.success) {
    throw new ConfigError(
      'SKILL_SSL_CERTIFICATE_INVALID',
      `Invalid ssl certificate type "${value}". Expected Wildcard or Trusted.`,
    )
  }
  return result.data
}

export function applyDeployResultToRaw(
  raw: JsonRecord,
  result: DeploySkillResult,
  runtime: SkillPublishingRuntime,
): void {
  const alexa = record(raw['alexa'])
  alexa['applicationId'] = result.skillId
  alexa['endpointUrl'] = result.endpointUrl
  alexa['sslCertificateType'] = result.sslCertificateType
  const publishing = record(alexa['publishing'])
  publishing['profile'] = runtime.profile
  if (runtime.binary !== 'ask') {
    publishing['binary'] = runtime.binary
  } else {
    delete publishing['binary']
  }
  publishing['vendorId'] = result.vendorId
  alexa['publishing'] = publishing
  raw['alexa'] = alexa
}

export interface PersistSkillDeploymentOptions {
  paths: CliPaths
  store: ConfigStore
  mode: 'config' | 'setup'
  raw: JsonRecord
  originalRaw?: JsonRecord
  configSha256?: string
  setupState?: SetupState
  applicationId: string
  files: ReadonlyMap<string, string>
  createDirectories?: string[]
}

export interface PersistedSkillDeployment {
  changed: boolean
  actions: ConfigAction[]
  backupPaths: string[]
  skillPackagePath?: string
}

export function persistSkillDeployment(
  options: PersistSkillDeploymentOptions,
): PersistedSkillDeployment {
  const packageChanged = !packageMatches(
    options.files,
    options.paths.skillPackagePath,
  )
  let configText: string | undefined
  if (options.mode === 'config') {
    const text = options.store.serialize(options.raw)
    const before =
      options.originalRaw !== undefined
        ? options.store.serialize(options.originalRaw)
        : undefined
    if (text !== before) {
      configText = text
    }
  }
  let setupStateText: string | undefined
  if (options.mode === 'setup') {
    if (options.setupState === undefined) {
      throw new ConfigError(
        'SKILL_SETUP_STATE_REQUIRED',
        'Cannot persist a deployed skill without setup state.',
      )
    }
    const state = makeSetupState({
      stage: 'console_ready',
      draft: options.raw,
      applicationId: options.applicationId,
      allowedUserIds: options.setupState.allowedUserIds,
      createdAt: options.setupState.createdAt,
    })
    setupStateText = serializeSetupState(state)
  }

  const createDirectories = [
    ...(existsSync(options.paths.configDir) ? [] : [options.paths.configDir]),
    ...(options.createDirectories ?? []),
  ]
  const plan = buildTransactionPlan({
    configPath: options.paths.configPath,
    ...(configText !== undefined
      ? {
          configText,
          ...(options.configSha256 !== undefined
            ? { configBeforeSha256: options.configSha256 }
            : {}),
        }
      : {}),
    ...(packageChanged
      ? {
          skillPackagePath: options.paths.skillPackagePath,
          skillPackageFiles: options.files,
        }
      : {}),
    ...(options.mode === 'setup' && setupStateText !== undefined
      ? {
          setupStatePath: options.paths.setupStatePath,
          setupStateText,
        }
      : {}),
    ...(createDirectories.length > 0 ? { createDirectories } : {}),
  })
  const applied = applyTransaction(plan)
  return {
    changed: applied.changed,
    actions: applied.actions,
    backupPaths: applied.backupPaths,
    ...(applied.skillPackagePath !== undefined
      ? { skillPackagePath: applied.skillPackagePath }
      : {}),
  }
}

export interface SetupSkillDeployOptions {
  paths: CliPaths
  store: ConfigStore
  io: CliIo
  prompt: PromptAdapter | null
  interactive: boolean
  yes: boolean
  json: boolean
  draft: JsonRecord
  setupState: SetupState
  applicationId?: string
  endpointUrl?: string
  sslCertificateType?: AlexaSslCertificateType
  deployRequested: boolean
  env?: NodeJS.ProcessEnv
  isAvailable?: SkillAvailabilityCheck
  runCommand?: SkillCommandRunner
  publisherFactory?: SkillPublisherFactory
  detectTunnel?: TunnelDetector
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
}

export type SetupSkillDeployOutcome =
  | { kind: 'skipped' }
  | { kind: 'declined' }
  | {
      kind: 'deployed'
      result: DeploySkillResult
      candidate: JsonRecord
      actions: ConfigAction[]
      backupPaths: string[]
      skillPackagePath?: string
    }
  | {
      kind: 'failed'
      code: string
      message: string
      failClosed: boolean
    }

/**
 * Optional skill deployment during `aata setup`. Failures degrade to the manual
 * console workflow unless `--yes --deploy-skill` explicitly requested automation.
 */
export async function maybeDeploySkillForSetup(
  options: SetupSkillDeployOptions,
): Promise<SetupSkillDeployOutcome> {
  const ui = skillUiFor(options.prompt, options.io, options.json)
  if (!options.deployRequested) {
    if (!options.interactive || options.prompt === null || options.yes) {
      return { kind: 'skipped' }
    }
    const accepted = await options.prompt.confirm({
      message:
        'Deploy and enable your Alexa skill automatically via `ask-cli` now? (Skip to use the manual Alexa Developer Console steps)',
      initialValue: false,
    })
    if (accepted !== true) {
      return { kind: 'declined' }
    }
  }

  const failClosed = options.deployRequested && options.yes === true
  const preflight = await preflightSkillDeploy({
    draft: options.draft,
    prompt: options.prompt,
    interactive: options.interactive,
    yes: options.yes,
    ...(options.endpointUrl !== undefined
      ? { endpointUrl: options.endpointUrl }
      : {}),
    ...(options.sslCertificateType !== undefined
      ? { sslCertificateType: options.sslCertificateType }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.isAvailable !== undefined
      ? { isAvailable: options.isAvailable }
      : {}),
    ...(options.runCommand !== undefined
      ? { runCommand: options.runCommand }
      : {}),
    ...(options.publisherFactory !== undefined
      ? { publisherFactory: options.publisherFactory }
      : {}),
    ...(options.detectTunnel !== undefined
      ? { detectTunnel: options.detectTunnel }
      : {}),
    ui,
  })
  if (!preflight.ok) {
    if ('cancelled' in preflight) {
      return { kind: 'declined' }
    }
    return {
      kind: 'failed',
      code: preflight.code,
      message: preflight.message,
      failClosed,
    }
  }

  const prepared = preflight.prepared
  ui.info(`Deploying Alexa skill with profile "${prepared.runtime.profile}"`)
  let result: DeploySkillResult
  try {
    result = await executeSkillDeploy(prepared, {
      ...(options.applicationId !== undefined
        ? { existingSkillId: options.applicationId }
        : {}),
      onStep: (step) => ui.info(step.message),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
  } catch (error) {
    return {
      kind: 'failed',
      code:
        error instanceof SkillPublisherError
          ? error.code
          : 'SKILL_DEPLOY_FAILED',
      message: (error as Error).message,
      failClosed,
    }
  }

  const candidate = cloneRecord(prepared.candidate)
  applyDeployResultToRaw(candidate, result, prepared.runtime)
  try {
    const files = buildSkillPackageFiles(rawSettings(candidate))
    const persisted = persistSkillDeployment({
      paths: options.paths,
      store: options.store,
      mode: 'setup',
      raw: candidate,
      setupState: options.setupState,
      applicationId: result.skillId,
      files,
    })
    ui.success(
      `Alexa skill ${result.skillId} is ready and enabled for testing.`,
    )
    return {
      kind: 'deployed',
      result,
      candidate,
      actions: persisted.actions,
      backupPaths: persisted.backupPaths,
      ...(persisted.skillPackagePath !== undefined
        ? { skillPackagePath: persisted.skillPackagePath }
        : {}),
    }
  } catch (error) {
    return {
      kind: 'failed',
      code: error instanceof ConfigError ? error.code : 'SKILL_PERSIST_FAILED',
      message: `The skill ${result.skillId} was deployed, but local files could not be updated: ${(error as Error).message}`,
      failClosed,
    }
  }
}
