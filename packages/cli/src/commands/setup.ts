import { existsSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  AlexaEndpointUrlSchema,
  ConfigError,
  InvocationNamesSchema,
  SecurityModeSchema,
  SUPPORTED_LOCALES,
  defaultInvocationName,
  expandHome,
  hashPin,
  normalizeInvocationName,
  type SecurityMode,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  createDefaultRegistry,
  isExecutableAvailable,
  resolveAntigravityBinary,
  type detectOpenCodeVersion,
} from '@any-agent-alexa/drivers'
import {
  SkillPublisherError,
  isPlaceholderEndpointUrl,
  type DeploySkillResult,
  type SignatureVerifierLike,
  type TimestampVerifierLike,
} from '@any-agent-alexa/alexa-skill'
import { agentTemplateFor, isAgentKind } from '../catalog/agents.js'
import { isSupportedLocale } from '../catalog/locales.js'
import {
  buildTransactionPlan,
  applyTransaction,
  type ConfigAction,
  type TransactionResult,
} from '../config/transaction.js'
import {
  loadSetupState,
  makeSetupState,
  serializeSetupState,
  type SetupStage,
  type SetupState,
} from '../config/setup-state.js'
import {
  assembleFinalConfig,
  cloneRecord,
  ensureDraftShape,
  packageMatches,
  planSecuritySummary,
  projectPackage,
  rawSettings,
  type JsonRecord,
} from '../setup/planner.js'
import {
  initialConsoleInstructions,
  finalStartInstructions,
} from '../setup/next-steps.js'
import { runSetupPromptJourney } from '../setup/prompts.js'
import { runPairingFlow } from '../setup/pairing.js'
import { maybeBindEcho, promptEchoOnboarding } from '../setup/echo.js'
import {
  applyDeployResultToRaw,
  ensureEndpointUrl,
  executeSkillDeploy,
  maybeDeploySkillForSetup,
  persistSkillDeployment,
  preflightSkillDeploy,
  resolveSslCertificateType,
  skillUiFor,
  PLACEHOLDER_ENDPOINT_MESSAGE,
  type SkillAvailabilityCheck,
  type SkillCommandRunner,
  type SkillPublisherFactory,
  type TunnelDetector,
} from '../setup/skill.js'
import { diagnose } from '../commands/doctor.js'
import {
  createCommandContext,
  confirmPlan,
  emitPlan,
  emitResult,
  errorFromUnknown,
  type CommandContext,
  type CommandOptions,
} from '../commands/common.js'
import type { CommandResult, SetupStatus } from '../ui/output.js'

export interface SetupCommandOptions extends CommandOptions {
  resume?: boolean
  applicationId?: string
  userId?: string[]
  agent?: string[]
  locale?: string[]
  defaultLocale?: string
  defaultAgent?: string
  workspace?: string[]
  defaultWorkspace?: string
  mode?: string
  pin?: string
  endpointUrl?: string
  sslCert?: string
  deploySkill?: boolean
  invocation?: string[]
  createDirectory?: boolean
  pairingTimeoutMs?: number
  /** Test/embedding hook for the pairing-only listener. */
  pairingSignatureVerifier?: SignatureVerifierLike
  pairingTimestampVerifier?: TimestampVerifierLike
  onPairingListening?: () => void
  /** Test/embedding hooks for skill deployment and tunnel detection. */
  tunnelDetector?: TunnelDetector
  skillEnv?: NodeJS.ProcessEnv
  skillIsAvailable?: SkillAvailabilityCheck
  skillRunCommand?: SkillCommandRunner
  skillPublisherFactory?: SkillPublisherFactory
  skillSleep?: (milliseconds: number) => Promise<void>
  skillNow?: () => number
  detectOpenCodeVersion?: typeof detectOpenCodeVersion
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function enabledAgentIds(draft: JsonRecord): string[] {
  return Object.entries(record(draft['agents']))
    .filter(([, agent]) => record(agent)['enabled'] !== false)
    .map(([id]) => id)
}

function findAgentByKind(draft: JsonRecord, kind: string): string | undefined {
  for (const [id, agent] of Object.entries(record(draft['agents']))) {
    if (record(agent)['driver'] === kind) {
      return id
    }
  }
  return undefined
}

function uniqueAgentId(draft: JsonRecord, base: string): string {
  let id = base
  let index = 2
  while (id in record(draft['agents'])) {
    id = `${base}-${index}`
    index += 1
  }
  return id
}

function detectAgentKinds(): Set<string> {
  const detected = new Set<string>()
  const templates = [
    'claude-code',
    'opencode',
    'codex',
    'hermes',
    'antigravity',
    'http-agent',
    'acp',
    'generic-cli',
  ] as const
  for (const kind of templates) {
    const template = agentTemplateFor(kind)
    if (kind === 'antigravity') {
      const binary = resolveAntigravityBinary('agy', process.env)
      if (isExecutableAvailable(binary, process.env)) {
        detected.add(kind)
      }
      continue
    }
    if (
      template.detectionBinaries.some((binary) =>
        isExecutableAvailable(binary, process.env),
      )
    ) {
      detected.add(kind)
    }
  }
  return detected
}

function parseSecurityMode(value: string): SecurityMode {
  const result = SecurityModeSchema.safeParse(value)
  if (!result.success) {
    throw new ConfigError(
      'SECURITY_MODE_INVALID',
      `Invalid security mode "${value}". Expected read-only, confirm-write or auto.`,
    )
  }
  return result.data
}

function applyPin(draft: JsonRecord, pin: string): void {
  if (!/^\d{4}$/.test(pin)) {
    throw new ConfigError('PIN_INVALID_FORMAT', 'PIN must be exactly 4 digits.')
  }
  const security =
    draft['security'] !== null &&
    typeof draft['security'] === 'object' &&
    !Array.isArray(draft['security'])
      ? (draft['security'] as JsonRecord)
      : {}
  draft['security'] = { ...security, ...hashPin(pin) }
}

function configureEnabledAgents(draft: JsonRecord, mode: SecurityMode): void {
  const agents = record(draft['agents'])
  for (const [id, value] of Object.entries(agents)) {
    const agent = record(value)
    if (agent['enabled'] !== false) {
      agent['securityMode'] = mode
      agents[id] = agent
    }
  }
  draft['agents'] = agents
}

function applyAgentFlags(
  draft: JsonRecord,
  drivers: readonly string[] | undefined,
): void {
  if (drivers === undefined || drivers.length === 0) {
    return
  }
  const agents = record(draft['agents'])
  for (const rawKind of drivers) {
    if (!isAgentKind(rawKind)) {
      throw new ConfigError(
        'AGENT_DRIVER_UNKNOWN',
        `Unknown driver "${rawKind}". Expected one of: claude-code, opencode, codex, hermes, antigravity, http-agent, acp, generic-cli.`,
      )
    }
    const template = agentTemplateFor(rawKind)
    const existing = findAgentByKind(draft, rawKind)
    if (existing !== undefined) {
      const agent = record(agents[existing])
      agent['enabled'] = true
      agents[existing] = agent
      continue
    }
    const id = uniqueAgentId(draft, template.defaultId)
    agents[id] = {
      driver: rawKind,
      displayName: template.displayName,
      aliases: template.defaultAliases,
      enabled: true,
      driverConfig: cloneRecord(template.defaultConfig),
    }
  }
  draft['agents'] = agents
  const defaults = record(draft['defaults'])
  const current = defaults['agentId']
  const currentEnabled =
    typeof current === 'string' &&
    current in agents &&
    record(agents[current])['enabled'] !== false
  if (!currentEnabled) {
    const first = Object.entries(agents).find(
      ([, agent]) => record(agent)['enabled'] !== false,
    )?.[0]
    if (first !== undefined) {
      defaults['agentId'] = first
    }
  }
  draft['defaults'] = defaults
}

function applyLocaleFlags(
  draft: JsonRecord,
  locales: readonly string[] | undefined,
  defaultLocaleFlag: string | undefined,
): void {
  const alexa = record(draft['alexa'])
  if (locales !== undefined && locales.length > 0) {
    const selected: SupportedLocale[] = []
    for (const value of locales) {
      if (!isSupportedLocale(value)) {
        throw new ConfigError(
          'LOCALE_INVALID',
          `Unsupported locale "${value}". Expected one of: ${SUPPORTED_LOCALES.join(', ')}.`,
        )
      }
      if (!selected.includes(value)) {
        selected.push(value)
      }
    }
    alexa['enabledLocales'] = selected
    const existingDefault =
      typeof alexa['defaultLocale'] === 'string'
        ? alexa['defaultLocale']
        : undefined
    alexa['defaultLocale'] =
      existingDefault !== undefined &&
      selected.includes(existingDefault as SupportedLocale)
        ? existingDefault
        : selected[0]
  }
  if (defaultLocaleFlag !== undefined) {
    if (!isSupportedLocale(defaultLocaleFlag)) {
      throw new ConfigError(
        'LOCALE_INVALID',
        `Unsupported locale "${defaultLocaleFlag}".`,
      )
    }
    const enabled = Array.isArray(alexa['enabledLocales'])
      ? (alexa['enabledLocales'] as SupportedLocale[])
      : [alexa['defaultLocale'] as SupportedLocale]
    if (!enabled.includes(defaultLocaleFlag)) {
      enabled.push(defaultLocaleFlag)
    }
    alexa['enabledLocales'] = enabled
    alexa['defaultLocale'] = defaultLocaleFlag
  }
  const enabled = Array.isArray(alexa['enabledLocales'])
    ? (alexa['enabledLocales'] as SupportedLocale[])
    : [alexa['defaultLocale'] as SupportedLocale]
  const names = record(alexa['invocationNames'])
  for (const key of Object.keys(names)) {
    if (!enabled.includes(key as SupportedLocale)) {
      delete names[key]
    }
  }
  alexa['invocationNames'] = names
  draft['alexa'] = alexa
}

function validateWorkspacePath(path: string): void {
  if (existsSync(path) && !statSync(path).isDirectory()) {
    throw new ConfigError(
      'WORKSPACE_PATH_NOT_DIRECTORY',
      `Workspace path is not a directory: ${path}`,
    )
  }
}

function applyWorkspaceFlags(
  draft: JsonRecord,
  paths: readonly string[] | undefined,
  defaultWorkspaceFlag: string | undefined,
  createDirectory: boolean,
  directoriesToCreate: string[],
): void {
  const workspaces = record(draft['workspaces'])
  for (const rawPath of paths ?? []) {
    const path = resolve(expandHome(rawPath))
    validateWorkspacePath(path)
    if (!existsSync(path)) {
      if (!createDirectory) {
        throw new ConfigError(
          'WORKSPACE_PATH_MISSING',
          `Workspace path does not exist: ${path}. Re-run with --create-directory to create an empty directory.`,
        )
      }
      directoriesToCreate.push(path)
    }
    let id = basename(path)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .toLowerCase()
    id = id.replace(/^[^a-z0-9]+/, '').replace(/[-.]+$/, '') || 'workspace'
    const existing = Object.entries(workspaces).find(
      ([, workspace]) => record(workspace)['path'] === path,
    )
    if (existing !== undefined) {
      id = existing[0]
    } else {
      let candidate = id
      let index = 2
      while (candidate in workspaces) {
        candidate = `${id}-${index}`
        index += 1
      }
      id = candidate
    }
    workspaces[id] = {
      ...record(workspaces[id]),
      path,
      displayName:
        typeof record(workspaces[id])['displayName'] === 'string'
          ? record(workspaces[id])['displayName']
          : basename(path) || 'Workspace',
      aliases:
        Array.isArray(record(workspaces[id])['aliases']) &&
        (record(workspaces[id])['aliases'] as unknown[]).length > 0
          ? record(workspaces[id])['aliases']
          : [basename(path) || 'workspace'],
      securityModeOverrides: record(
        record(workspaces[id])['securityModeOverrides'],
      ),
    }
  }
  draft['workspaces'] = workspaces
  const defaults = record(draft['defaults'])
  if (defaultWorkspaceFlag !== undefined) {
    if (!(defaultWorkspaceFlag in workspaces)) {
      throw new ConfigError(
        'WORKSPACE_NOT_FOUND',
        `Default workspace "${defaultWorkspaceFlag}" does not exist.`,
      )
    }
    defaults['workspaceId'] = defaultWorkspaceFlag
  } else if (
    typeof defaults['workspaceId'] !== 'string' &&
    Object.keys(workspaces).length > 0
  ) {
    defaults['workspaceId'] = Object.keys(workspaces)[0]
  }
  draft['defaults'] = defaults
}

function applyInvocationFlags(
  draft: JsonRecord,
  values: readonly string[] | undefined,
): void {
  if (values === undefined || values.length === 0) {
    return
  }
  const alexa = record(draft['alexa'])
  const enabled = Array.isArray(alexa['enabledLocales'])
    ? (alexa['enabledLocales'] as SupportedLocale[])
    : [alexa['defaultLocale'] as SupportedLocale]
  const names = record(alexa['invocationNames'])
  for (const value of values) {
    const separator = value.indexOf('=')
    if (separator <= 0) {
      throw new ConfigError(
        'INVOCATION_INVALID',
        `Invalid --invocation "${value}". Expected locale=phrase.`,
      )
    }
    const locale = value.slice(0, separator).trim()
    const phrase = value.slice(separator + 1).trim()
    if (!isSupportedLocale(locale)) {
      throw new ConfigError('LOCALE_INVALID', `Unsupported locale "${locale}".`)
    }
    if (!enabled.includes(locale)) {
      throw new ConfigError(
        'LOCALE_NOT_ENABLED',
        `Run 'aata locales enable ${locale}' first.`,
      )
    }
    const result = InvocationNamesSchema.safeParse({ [locale]: phrase })
    if (!result.success) {
      throw new ConfigError(
        'INVOCATION_INVALID',
        result.error.issues[0]?.message ?? 'Invalid invocation name.',
      )
    }
    const normalized = normalizeInvocationName(phrase)
    if (normalized === defaultInvocationName(locale)) {
      delete names[locale]
    } else {
      names[locale] = normalized
    }
  }
  alexa['invocationNames'] = names
  draft['alexa'] = alexa
}

function applyEndpointFlag(
  draft: JsonRecord,
  endpointUrl: string | undefined,
): void {
  if (endpointUrl === undefined) {
    return
  }
  if (isPlaceholderEndpointUrl(endpointUrl)) {
    throw new ConfigError('ENDPOINT_INVALID', PLACEHOLDER_ENDPOINT_MESSAGE)
  }
  const result = AlexaEndpointUrlSchema.safeParse(endpointUrl)
  if (!result.success) {
    throw new ConfigError(
      'ENDPOINT_INVALID',
      result.error.issues[0]?.message ?? 'Invalid endpointUrl.',
    )
  }
  const alexa = record(draft['alexa'])
  alexa['endpointUrl'] = result.data
  draft['alexa'] = alexa
}

function applySslCertFlag(
  draft: JsonRecord,
  sslCert: string | undefined,
): void {
  if (sslCert === undefined) {
    return
  }
  const alexa = record(draft['alexa'])
  alexa['sslCertificateType'] = resolveSslCertificateType(sslCert)
  draft['alexa'] = alexa
}

function applyIdentityFlags(
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[] | undefined,
): { applicationId?: string; allowedUserIds: string[] } {
  const alexa = record(draft['alexa'])
  const existingApplicationId =
    typeof alexa['applicationId'] === 'string'
      ? alexa['applicationId']
      : undefined
  const existingUserIds = Array.isArray(alexa['allowedUserIds'])
    ? (alexa['allowedUserIds'] as string[])
    : []
  const resolvedApplicationId =
    applicationId !== undefined && applicationId.trim() !== ''
      ? applicationId.trim()
      : existingApplicationId
  const resolvedUserIds = [
    ...new Set(
      (userIds !== undefined && userIds.length > 0 ? userIds : existingUserIds)
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ]
  if (resolvedApplicationId !== undefined) {
    alexa['applicationId'] = resolvedApplicationId
  }
  if (resolvedUserIds.length > 0) {
    alexa['allowedUserIds'] = resolvedUserIds
  }
  draft['alexa'] = alexa
  return {
    ...(resolvedApplicationId !== undefined
      ? { applicationId: resolvedApplicationId }
      : {}),
    allowedUserIds: resolvedUserIds,
  }
}

function ensureExplicitLocales(draft: JsonRecord): void {
  const alexa = record(draft['alexa'])
  if (!Array.isArray(alexa['enabledLocales'])) {
    alexa['enabledLocales'] = [
      typeof alexa['defaultLocale'] === 'string'
        ? alexa['defaultLocale']
        : 'es-ES',
    ]
  }
  if (!Array.isArray(alexa['invocationNames'])) {
    alexa['invocationNames'] = record(alexa['invocationNames'])
  }
  draft['alexa'] = alexa
}

function ensureDefaultAgent(draft: JsonRecord): void {
  const agents = record(draft['agents'])
  const defaults = record(draft['defaults'])
  const current =
    typeof defaults['agentId'] === 'string' ? defaults['agentId'] : undefined
  const currentValid =
    current !== undefined &&
    current in agents &&
    record(agents[current])['enabled'] !== false
  if (!currentValid) {
    const first = Object.entries(agents).find(
      ([, agent]) => record(agent)['enabled'] !== false,
    )?.[0]
    if (first !== undefined) {
      defaults['agentId'] = first
    } else {
      delete defaults['agentId']
    }
  }
  draft['defaults'] = defaults
}

function validateWorkspacePaths(
  draft: JsonRecord,
  directoriesToCreate: readonly string[],
): void {
  for (const [workspaceId, value] of Object.entries(
    record(draft['workspaces']),
  )) {
    const path = record(value)['path']
    if (typeof path !== 'string') {
      continue
    }
    if (directoriesToCreate.includes(path)) {
      continue
    }
    if (!existsSync(path)) {
      throw new ConfigError(
        'SETUP_WORKSPACE_PATH_MISSING',
        `Workspace "${workspaceId}" path does not exist: ${path}`,
      )
    }
    if (!statSync(path).isDirectory()) {
      throw new ConfigError(
        'SETUP_WORKSPACE_PATH_NOT_DIRECTORY',
        `Workspace "${workspaceId}" path is not a directory: ${path}`,
      )
    }
  }
}

function validateLocalDraft(draft: JsonRecord): void {
  const alexa = record(draft['alexa'])
  const enabled = Array.isArray(alexa['enabledLocales'])
    ? (alexa['enabledLocales'] as string[])
    : [alexa['defaultLocale'] as string]
  if (enabled.length === 0) {
    throw new ConfigError(
      'SETUP_LOCALES_REQUIRED',
      'Enable at least one locale.',
    )
  }
  if (!enabled.includes(alexa['defaultLocale'] as string)) {
    throw new ConfigError(
      'SETUP_DEFAULT_LOCALE_INVALID',
      'The default locale must be enabled.',
    )
  }
  const agents = record(draft['agents'])
  const enabledAgents = enabledAgentIds(draft)
  if (enabledAgents.length === 0) {
    throw new ConfigError(
      'SETUP_AGENTS_REQUIRED',
      'Enable at least one agent before setup can finish.',
    )
  }
  const defaults = record(draft['defaults'])
  if (
    typeof defaults['agentId'] !== 'string' ||
    !(defaults['agentId'] in agents)
  ) {
    throw new ConfigError(
      'SETUP_DEFAULT_AGENT_REQUIRED',
      'Select a default agent from the enabled agents.',
    )
  }
  if (record(agents[defaults['agentId']])['enabled'] === false) {
    throw new ConfigError(
      'SETUP_DEFAULT_AGENT_DISABLED',
      'The default agent must be enabled.',
    )
  }
  for (const [id, value] of Object.entries(agents)) {
    const agent = record(value)
    const driver = agent['driver']
    if (typeof driver !== 'string' || !isAgentKind(driver)) {
      throw new ConfigError(
        'SETUP_AGENT_INVALID',
        `Agent "${id}" has an unknown driver.`,
      )
    }
    if (agent['enabled'] !== false) {
      try {
        createDefaultRegistry().validateDriverConfig(
          driver,
          record(agent['driverConfig']),
        )
      } catch (error) {
        throw new ConfigError(
          'SETUP_AGENT_INVALID',
          `Agent "${id}" has an invalid driverConfig: ${(error as Error).message}`,
        )
      }
    }
  }
  for (const [workspaceId, value] of Object.entries(
    record(draft['workspaces']),
  )) {
    const workspace = record(value)
    if (typeof workspace['path'] !== 'string' || workspace['path'] === '') {
      throw new ConfigError(
        'SETUP_WORKSPACE_INVALID',
        `Workspace "${workspaceId}" requires a path.`,
      )
    }
    if (
      typeof workspace['defaultAgentId'] === 'string' &&
      !(workspace['defaultAgentId'] in agents)
    ) {
      throw new ConfigError(
        'SETUP_WORKSPACE_INVALID',
        `Workspace "${workspaceId}" references unknown agent "${workspace['defaultAgentId']}".`,
      )
    }
    if (
      typeof workspace['defaultAgentId'] === 'string' &&
      record(agents[workspace['defaultAgentId']])['enabled'] === false
    ) {
      throw new ConfigError(
        'SETUP_WORKSPACE_INVALID',
        `Workspace "${workspaceId}" references a disabled agent.`,
      )
    }
  }
  const invocationNames = record(alexa['invocationNames'])
  for (const locale of Object.keys(invocationNames)) {
    if (!enabled.includes(locale)) {
      throw new ConfigError(
        'SETUP_INVOCATION_INVALID',
        `Invocation override for ${locale} requires that locale to be enabled.`,
      )
    }
  }
  if (defaults['securityMode'] === 'confirm-write') {
    const security = record(draft['security'])
    const hasPin =
      typeof security['pinHash'] === 'string' &&
      typeof security['pinSalt'] === 'string'
    if (!hasPin) {
      throw new ConfigError(
        'SETUP_PIN_REQUIRED',
        "confirm-write requires a PIN. Run 'aata security pin' or pass --pin.",
      )
    }
  }
}

function setupStateStage(applicationId: string | undefined): SetupStage {
  return applicationId === undefined ? 'local_ready' : 'console_ready'
}

function createSetupState(
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[],
  existing: SetupState | null,
): SetupState {
  return makeSetupState({
    stage: setupStateStage(applicationId),
    draft,
    ...(applicationId !== undefined ? { applicationId } : {}),
    allowedUserIds: [...userIds],
    ...(existing !== null ? { createdAt: existing.createdAt } : {}),
  })
}

function planSummaryLines(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[],
  packageFiles: ReadonlyMap<string, string>,
  authMode: 'final' | 'state',
  directoriesToCreate: readonly string[] = [],
  amazonMode: 'manual' | 'deploy' | 'optional' = 'manual',
): string[] {
  const alexa = record(draft['alexa'])
  const enabled = Array.isArray(alexa['enabledLocales'])
    ? (alexa['enabledLocales'] as string[])
    : [alexa['defaultLocale'] as string]
  const agents = Object.entries(record(draft['agents']))
    .filter(([, agent]) => record(agent)['enabled'] !== false)
    .map(([id, agent]) => `${id} (${String(record(agent)['driver'])})`)
  const workspaces = Object.entries(record(draft['workspaces'])).map(
    ([id, workspace]) => `${id} (${String(record(workspace)['path'])})`,
  )
  const names = enabled.map(
    (locale) =>
      `${locale}="${record(alexa['invocationNames'])[locale] ?? defaultInvocationName(locale as SupportedLocale)}"`,
  )
  return [
    `Config path: ${context.paths.configPath}`,
    ...(authMode === 'state'
      ? [`Setup state path: ${context.paths.setupStatePath}`]
      : []),
    `Locales: ${enabled.join(', ')} (default ${String(alexa['defaultLocale'])})`,
    `Agents: ${agents.join(', ') || '(none)'}`,
    `Workspaces: ${workspaces.join(', ') || '(none)'}`,
    `Security: ${planSecuritySummary(draft)}`,
    `Invocation names: ${names.join(', ')}`,
    `Endpoint: ${
      typeof alexa['endpointUrl'] === 'string'
        ? alexa['endpointUrl']
        : 'https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa (placeholder)'
    }`,
    `SSL certificate: ${
      typeof alexa['sslCertificateType'] === 'string'
        ? alexa['sslCertificateType']
        : 'Wildcard'
    }`,
    `Skill package: ${context.paths.skillPackagePath} (${String(packageFiles.size)} JSON files)`,
    `Directories to create: ${
      directoriesToCreate.length > 0 ? directoriesToCreate.join(', ') : '(none)'
    }`,
    authMode === 'final'
      ? `Alexa identity: ${applicationId ?? '(missing)'}; ${String(userIds.length)} allowed user(s)`
      : 'Alexa identity: pending manual console setup',
    amazonMode === 'deploy'
      ? 'Amazon changes: automated development-stage deployment via ask-cli'
      : amazonMode === 'optional'
        ? 'Amazon changes: optional ask-cli deployment or manual console steps'
        : authMode === 'final'
          ? 'Amazon changes: manual'
          : 'Amazon changes: manual console steps and pairing remain',
  ]
}

async function maybeConfirm(
  context: CommandContext,
  planLines: readonly string[],
  options: { requireConfirmation: boolean },
): Promise<'approved' | 'declined' | 'needs_confirmation' | 'planned'> {
  const willPrompt =
    options.requireConfirmation &&
    context.options.yes !== true &&
    context.options.dryRun !== true &&
    context.interactive &&
    context.prompt !== null
  if (!willPrompt) {
    emitPlan(context.io, planLines, { json: context.options.json === true })
  }
  if (context.options.dryRun === true) {
    return 'planned'
  }
  if (!options.requireConfirmation || context.options.yes === true) {
    return 'approved'
  }
  if (!context.interactive || context.prompt === null) {
    return 'needs_confirmation'
  }
  const approved = await confirmPlan(context.prompt, planLines)
  return approved === true ? 'approved' : 'declined'
}

function setupResult(
  context: CommandContext,
  status: SetupStatus,
  actions: ConfigAction[],
  options: {
    changed: boolean
    nextSteps?: string[]
    error?: { code: string; message: string }
    skillPackagePath?: string
    backupPaths?: string[]
  },
): number {
  const result: CommandResult = {
    status,
    actions,
    changed: options.changed,
    configPath: context.paths.configPath,
    ...(options.skillPackagePath !== undefined
      ? { skillPackagePath: options.skillPackagePath }
      : {}),
    ...(options.backupPaths !== undefined && options.backupPaths.length > 0
      ? { backupPaths: options.backupPaths }
      : {}),
    ...(options.nextSteps !== undefined
      ? { nextSteps: options.nextSteps }
      : {}),
    ...(options.error !== undefined ? { error: options.error } : {}),
  }
  return emitResult(context.io, result, {
    json: context.options.json === true,
    humanLines:
      status === 'cancelled' ? ['Setup cancelled. No changes were made.'] : [],
    nonInteractive: !context.interactive,
  })
}

function finalizeError(
  context: CommandContext,
  options: { deployResult?: DeploySkillResult },
  error: unknown,
): number {
  const result = errorFromUnknown(context.paths, error)
  if (options.deployResult !== undefined) {
    result.error = {
      code: result.error?.code ?? 'SETUP_FINALIZE_FAILED',
      message: `${result.error?.message ?? 'Setup finalization failed'}. The Alexa skill ${options.deployResult.skillId} was deployed; check the local configuration before retrying.`,
    }
  }
  return emitResult(context.io, result, {
    json: context.options.json === true,
    nonInteractive: !context.interactive,
  })
}

async function finalizeSetup(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string,
  userIds: readonly string[],
  existingState: SetupState | null,
  options: {
    requireConfirmation: boolean
    directoriesToCreate?: string[]
    amazonMode?: 'manual' | 'deploy' | 'optional'
    deployResult?: DeploySkillResult
    extraNextSteps?: string[]
  },
): Promise<number> {
  ensureExplicitLocales(draft)
  ensureDefaultAgent(draft)
  const finalRaw = assembleFinalConfig(draft, applicationId, userIds)
  let config
  try {
    config = context.store.validate(finalRaw)
  } catch (error) {
    return finalizeError(context, options, error)
  }
  const configText = context.store.serialize(finalRaw)
  const loaded = context.store.load()
  const configChanged = !loaded.exists || loaded.rawText !== configText
  const settings = rawSettings(finalRaw)
  const files = projectPackage(settings)
  const packageChanged = !packageMatches(files, context.paths.skillPackagePath)
  const createDirectories = [
    ...(!existsSync(context.paths.configDir) ? [context.paths.configDir] : []),
    ...(options.directoriesToCreate ?? []),
  ]

  const transaction = buildTransactionPlan({
    configPath: context.paths.configPath,
    ...(configChanged
      ? {
          configText,
          ...(loaded.exists ? { configBeforeSha256: loaded.sha256 } : {}),
        }
      : {}),
    ...(packageChanged
      ? {
          skillPackagePath: context.paths.skillPackagePath,
          skillPackageFiles: files,
        }
      : {}),
    ...(existingState !== null
      ? { setupStatePath: context.paths.setupStatePath, setupStateText: null }
      : {}),
    ...(createDirectories.length > 0 ? { createDirectories } : {}),
  })

  const planLines = planSummaryLines(
    context,
    finalRaw,
    applicationId,
    userIds,
    files,
    'final',
    createDirectories,
    options.amazonMode ??
      (options.deployResult !== undefined ? 'deploy' : 'manual'),
  )
  const decision = await maybeConfirm(context, planLines, {
    requireConfirmation: options.requireConfirmation,
  })
  if (decision === 'planned') {
    return setupResult(context, 'planned', transaction.actions, {
      changed: transaction.actions.length > 0,
      skillPackagePath: context.paths.skillPackagePath,
    })
  }
  if (decision === 'declined') {
    return setupResult(context, 'cancelled', transaction.actions, {
      changed: false,
      nextSteps: [],
    })
  }
  if (decision === 'needs_confirmation') {
    return setupResult(context, 'needs_confirmation', transaction.actions, {
      changed: transaction.actions.length > 0,
      nextSteps: ['Re-run with --yes to apply this setup plan.'],
    })
  }

  let applied
  try {
    applied = applyTransaction(transaction)
  } catch (error) {
    return finalizeError(context, options, error)
  }

  // Doctor is advisory during setup: a missing local agent binary must not roll
  // back an otherwise valid local setup or make offline first-run impossible.
  // The report is surfaced in `nextSteps`; operational commands (`doctor`,
  // `start`, config transactions) still fail with exit 1 on real failures.
  const doctor = await diagnose({ configPath: context.paths.configPath })
  const deployLines =
    options.deployResult !== undefined
      ? [
          `Alexa skill ${options.deployResult.skillId} is deployed and enabled for testing.`,
          `Endpoint: ${options.deployResult.endpointUrl}`,
          '',
        ]
      : []
  const instructions = [
    ...(options.extraNextSteps ?? []),
    ...deployLines,
    ...finalStartInstructions(settings, config.server.port),
  ]
  const doctorLines = doctor.ok
    ? []
    : [
        'Doctor reported issues. Review them before testing:',
        ...doctor.checks
          .filter((check) => check.status !== 'pass')
          .map(
            (check) =>
              `[${check.status.toUpperCase()}] ${check.name}: ${check.detail}`,
          ),
      ]
  return setupResult(context, 'ready', applied.actions, {
    changed: applied.changed,
    skillPackagePath: context.paths.skillPackagePath,
    backupPaths: applied.backupPaths,
    nextSteps: [...instructions, ...doctorLines],
  })
}

async function persistSetupState(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[],
  existingState: SetupState | null,
  options: {
    requireConfirmation: boolean
    stage?: SetupStage
    directoriesToCreate?: string[]
    amazonMode?: 'manual' | 'deploy' | 'optional'
    afterPersisted?: (input: {
      draft: JsonRecord
      applicationId?: string
      userIds: readonly string[]
      state: SetupState
      applied: TransactionResult
    }) => Promise<number | undefined>
  },
): Promise<number> {
  ensureExplicitLocales(draft)
  ensureDefaultAgent(draft)
  validateLocalDraft(draft)
  const state = createSetupState(draft, applicationId, userIds, existingState)
  if (options.stage !== undefined) {
    state.stage = options.stage
  }
  const settings = rawSettings(draft)
  const files = projectPackage(settings)
  const packageChanged = !packageMatches(files, context.paths.skillPackagePath)
  const createDirectories = [
    ...(!existsSync(context.paths.configDir) ? [context.paths.configDir] : []),
    ...(options.directoriesToCreate ?? []),
  ]
  const transaction = buildTransactionPlan({
    configPath: context.paths.configPath,
    ...(packageChanged
      ? {
          skillPackagePath: context.paths.skillPackagePath,
          skillPackageFiles: files,
        }
      : {}),
    setupStatePath: context.paths.setupStatePath,
    setupStateText: serializeSetupState(state),
    ...(createDirectories.length > 0 ? { createDirectories } : {}),
  })
  const planLines = planSummaryLines(
    context,
    draft,
    applicationId,
    userIds,
    files,
    'state',
    createDirectories,
    options.amazonMode ?? 'manual',
  )
  const decision = await maybeConfirm(context, planLines, {
    requireConfirmation: options.requireConfirmation,
  })
  if (decision === 'planned') {
    return setupResult(context, 'planned', transaction.actions, {
      changed: transaction.actions.length > 0,
      skillPackagePath: context.paths.skillPackagePath,
    })
  }
  if (decision === 'declined') {
    return setupResult(context, 'cancelled', transaction.actions, {
      changed: false,
    })
  }
  if (decision === 'needs_confirmation') {
    return setupResult(context, 'needs_confirmation', transaction.actions, {
      changed: transaction.actions.length > 0,
      nextSteps: ['Re-run with --yes to apply this setup plan.'],
    })
  }
  let applied
  try {
    applied = applyTransaction(transaction)
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  if (options.afterPersisted !== undefined) {
    const after = await options.afterPersisted({
      draft,
      ...(applicationId !== undefined ? { applicationId } : {}),
      userIds,
      state,
      applied,
    })
    if (after !== undefined) {
      return after
    }
  }
  const instructions = [
    ...initialConsoleInstructions(settings, context.paths.skillPackagePath),
    'When you finish the Alexa Developer Console steps, run: aata setup --resume',
  ]
  return setupResult(context, 'needs_alexa_setup', applied.actions, {
    changed: applied.changed,
    skillPackagePath: context.paths.skillPackagePath,
    backupPaths: applied.backupPaths,
    nextSteps: instructions,
  })
}

async function saveSetupStateOnly(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[],
  existingState: SetupState,
  stage: SetupStage,
): Promise<void> {
  const state = createSetupState(draft, applicationId, userIds, existingState)
  state.stage = stage
  const transaction = buildTransactionPlan({
    configPath: context.paths.configPath,
    setupStatePath: context.paths.setupStatePath,
    setupStateText: serializeSetupState(state),
    ...(existsSync(context.paths.configDir)
      ? {}
      : { createDirectories: [context.paths.configDir] }),
  })
  applyTransaction(transaction)
}

function skillPreflightOptionsForSetup(
  context: CommandContext,
  draft: JsonRecord,
  options: SetupCommandOptions,
  mode: { interactive: boolean; yes: boolean },
): Parameters<typeof preflightSkillDeploy>[0] {
  return {
    draft,
    prompt: context.prompt,
    interactive: mode.interactive,
    yes: mode.yes,
    ...(options.endpointUrl !== undefined
      ? { endpointUrl: options.endpointUrl }
      : {}),
    ...(options.skillEnv !== undefined ? { env: options.skillEnv } : {}),
    ...(options.skillIsAvailable !== undefined
      ? { isAvailable: options.skillIsAvailable }
      : {}),
    ...(options.skillRunCommand !== undefined
      ? { runCommand: options.skillRunCommand }
      : {}),
    ...(options.skillPublisherFactory !== undefined
      ? { publisherFactory: options.skillPublisherFactory }
      : {}),
    ...(options.tunnelDetector !== undefined
      ? { detectTunnel: options.tunnelDetector }
      : {}),
    ui: skillUiFor(context.prompt, context.io, context.options.json === true),
  }
}

function setupSkillDeployErrorResult(
  context: CommandContext,
  error: unknown,
): number {
  const code =
    error instanceof SkillPublisherError
      ? error.code
      : error instanceof ConfigError
        ? error.code
        : 'SKILL_DEPLOY_FAILED'
  return emitResult(
    context.io,
    {
      status: 'error',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      error: { code, message: (error as Error).message },
      ...(error instanceof SkillPublisherError && error.vendors !== undefined
        ? { data: { vendors: error.vendors } }
        : {}),
    },
    {
      json: context.options.json === true,
      nonInteractive: true,
    },
  )
}

/**
 * `aata setup --yes --deploy-skill`: fail-closed prerequisites are checked
 * before any local file is written, so a corrected retry is never blocked by a
 * partial setup.json.
 */
async function runNonInteractiveDeploySetup(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string | undefined,
  userIds: readonly string[],
  existingState: SetupState | null,
  options: SetupCommandOptions,
  directoriesToCreate: readonly string[],
): Promise<number> {
  const ui = skillUiFor(
    context.prompt,
    context.io,
    context.options.json === true,
  )
  const preflight = await preflightSkillDeploy(
    skillPreflightOptionsForSetup(context, draft, options, {
      interactive: false,
      yes: true,
    }),
  )
  if (!preflight.ok) {
    if ('cancelled' in preflight) {
      return emitResult(
        context.io,
        {
          status: 'cancelled',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
        },
        {
          json: context.options.json === true,
          humanLines: ['Cancelled. No changes were made.'],
          nonInteractive: true,
        },
      )
    }
    return emitResult(
      context.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        error: { code: preflight.code, message: preflight.message },
        ...(preflight.vendors !== undefined
          ? { data: { vendors: preflight.vendors } }
          : {}),
      },
      {
        json: context.options.json === true,
        nonInteractive: true,
      },
    )
  }

  let result: DeploySkillResult
  try {
    result = await executeSkillDeploy(preflight.prepared, {
      ...(applicationId !== undefined
        ? { existingSkillId: applicationId }
        : {}),
      onStep: (step) => ui.info(step.message),
      ...(options.skillSleep !== undefined
        ? { sleep: options.skillSleep }
        : {}),
      ...(options.skillNow !== undefined ? { now: options.skillNow } : {}),
    })
  } catch (error) {
    return setupSkillDeployErrorResult(context, error)
  }

  const candidate = cloneRecord(preflight.prepared.candidate)
  applyDeployResultToRaw(candidate, result, preflight.prepared.runtime)

  if (userIds.length > 0) {
    return await finalizeSetup(
      context,
      candidate,
      result.skillId,
      userIds,
      existingState,
      {
        requireConfirmation: true,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: 'deploy',
        deployResult: result,
      },
    )
  }

  const state = makeSetupState({
    stage: 'console_ready',
    draft: candidate,
    applicationId: result.skillId,
    allowedUserIds: existingState?.allowedUserIds ?? [],
    ...(existingState !== null ? { createdAt: existingState.createdAt } : {}),
  })
  let persisted
  try {
    const files = projectPackage(rawSettings(candidate))
    persisted = persistSkillDeployment({
      paths: context.paths,
      store: context.store,
      mode: 'setup',
      raw: candidate,
      setupState: state,
      applicationId: result.skillId,
      files,
      createDirectories: [...directoriesToCreate],
    })
  } catch (error) {
    return emitResult(
      context.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        error: {
          code:
            error instanceof ConfigError ? error.code : 'SKILL_PERSIST_FAILED',
          message: `The skill ${result.skillId} was deployed, but local files could not be updated: ${(error as Error).message}`,
        },
      },
      {
        json: context.options.json === true,
        nonInteractive: true,
      },
    )
  }

  const port = Number(record(candidate['server'])['port'] ?? 3456)
  return setupResult(context, 'needs_alexa_setup', persisted.actions, {
    changed: persisted.changed,
    skillPackagePath:
      persisted.skillPackagePath ?? context.paths.skillPackagePath,
    backupPaths: persisted.backupPaths,
    nextSteps: [
      `Alexa skill ${result.skillId} is deployed and enabled for testing.`,
      `Endpoint: ${result.endpointUrl}`,
      '',
      'Next steps:',
      `1. Expose the bridge: tailscale funnel ${String(port)} (or cloudflared tunnel --url http://127.0.0.1:${String(port)}).`,
      '2. Run: aata setup --resume',
    ],
  })
}

async function maybeDeployBeforeFinalize(
  context: CommandContext,
  draft: JsonRecord,
  applicationId: string,
  userIds: readonly string[],
  existingState: SetupState | null,
  options: SetupCommandOptions,
  directoriesToCreate: readonly string[],
): Promise<number> {
  const deployRequested = options.deploySkill === true
  const canPrompt =
    context.interactive &&
    context.prompt !== null &&
    context.options.yes !== true
  if (!context.interactive && context.options.yes !== true) {
    return await finalizeSetup(
      context,
      draft,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: true,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: deployRequested ? 'deploy' : 'manual',
      },
    )
  }
  if (context.options.dryRun === true) {
    return await finalizeSetup(
      context,
      draft,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: true,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: deployRequested ? 'deploy' : 'manual',
      },
    )
  }
  if (!deployRequested) {
    if (!canPrompt || context.prompt === null) {
      return await finalizeSetup(
        context,
        draft,
        applicationId,
        userIds,
        existingState,
        {
          requireConfirmation: true,
          directoriesToCreate: [...directoriesToCreate],
        },
      )
    }
    const accepted = await context.prompt.confirm({
      message:
        'Deploy and enable your Alexa skill automatically via `ask-cli` now? (Skip to use the manual Alexa Developer Console steps)',
      initialValue: false,
    })
    if (accepted !== true) {
      return await finalizeSetup(
        context,
        draft,
        applicationId,
        userIds,
        existingState,
        {
          requireConfirmation: true,
          directoriesToCreate: [...directoriesToCreate],
          amazonMode: 'manual',
        },
      )
    }
  }

  if (!canPrompt || context.prompt === null) {
    return await finalizeSetup(
      context,
      draft,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: true,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: deployRequested ? 'deploy' : 'manual',
      },
    )
  }

  let planRaw: JsonRecord
  try {
    planRaw = assembleFinalConfig(cloneRecord(draft), applicationId, userIds)
    context.store.validate(planRaw)
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  const settings = rawSettings(planRaw)
  const files = projectPackage(settings)
  const createDirectories = [
    ...(!existsSync(context.paths.configDir) ? [context.paths.configDir] : []),
    ...directoriesToCreate,
  ]
  const planLines = planSummaryLines(
    context,
    planRaw,
    applicationId,
    userIds,
    files,
    'final',
    createDirectories,
    'deploy',
  )
  const approved = await confirmPlan(
    context.prompt,
    planLines,
    'Apply these changes and deploy the Alexa skill?',
  )
  if (approved !== true) {
    return setupResult(context, 'cancelled', [], {
      changed: false,
      nextSteps: [],
    })
  }

  const ui = skillUiFor(
    context.prompt,
    context.io,
    context.options.json === true,
  )
  const preflight = await preflightSkillDeploy(
    skillPreflightOptionsForSetup(context, draft, options, {
      interactive: context.interactive,
      yes: context.options.yes === true,
    }),
  )
  if (!preflight.ok) {
    if ('cancelled' in preflight) {
      return setupResult(context, 'cancelled', [], {
        changed: false,
        nextSteps: [],
      })
    }
    return await finalizeSetup(
      context,
      draft,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: false,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: 'manual',
        extraNextSteps: [
          `Warning: automatic skill deployment did not finish: ${preflight.message}`,
          '',
        ],
      },
    )
  }

  let result: DeploySkillResult
  try {
    result = await executeSkillDeploy(preflight.prepared, {
      existingSkillId: applicationId,
      onStep: (step) => ui.info(step.message),
      ...(options.skillSleep !== undefined
        ? { sleep: options.skillSleep }
        : {}),
      ...(options.skillNow !== undefined ? { now: options.skillNow } : {}),
    })
  } catch (error) {
    return await finalizeSetup(
      context,
      preflight.prepared.candidate,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: false,
        directoriesToCreate: [...directoriesToCreate],
        amazonMode: 'manual',
        extraNextSteps: [
          `Warning: automatic skill deployment did not finish: ${(error as Error).message}`,
          '',
        ],
      },
    )
  }

  const candidate = cloneRecord(preflight.prepared.candidate)
  applyDeployResultToRaw(candidate, result, preflight.prepared.runtime)
  return await finalizeSetup(
    context,
    candidate,
    result.skillId,
    userIds,
    existingState,
    {
      requireConfirmation: false,
      directoriesToCreate: [...directoriesToCreate],
      amazonMode: 'deploy',
      deployResult: result,
    },
  )
}

export async function runSetup(
  options: SetupCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    if (options.resume === true) {
      return await runSetupResume(context, options)
    }

    const loaded = context.store.load()
    let existingConfig
    if (loaded.exists) {
      existingConfig = context.store.validate(loaded.raw)
    }
    const existingState = loadSetupState(context.paths.setupStatePath)
    if (existingState !== null && existingConfig === undefined) {
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: {
            code: 'SETUP_STATE_EXISTS',
            message:
              "A resumable setup was found. Run 'aata setup --resume' to continue.",
          },
        },
        { json: context.options.json === true, nonInteractive: true },
      )
    }

    const draft = ensureDraftShape(
      existingConfig !== undefined ? loaded.raw : existingState?.draft,
      context.paths.configPath,
    )
    const directoriesToCreate: string[] = []
    const freshConfig = existingConfig === undefined && existingState === null
    const explicitAgentScope = (options.agent?.length ?? 0) > 0
    const agentFlags = [...(options.agent ?? [])]
    let localeFlags = [...(options.locale ?? [])]
    let explicitLocaleScope =
      localeFlags.length > 0 || options.defaultLocale !== undefined
    if (
      freshConfig &&
      !explicitLocaleScope &&
      options.defaultLocale !== undefined
    ) {
      localeFlags = [options.defaultLocale]
      explicitLocaleScope = true
    }
    if (
      freshConfig &&
      context.options.dryRun === true &&
      (!explicitAgentScope || !explicitLocaleScope)
    ) {
      if (!explicitAgentScope) {
        agentFlags.push('claude-code')
      }
      if (!explicitLocaleScope) {
        localeFlags = ['es-ES']
      }
    }

    applyAgentFlags(draft, agentFlags)
    applyLocaleFlags(draft, localeFlags, options.defaultLocale)
    applyWorkspaceFlags(
      draft,
      options.workspace,
      options.defaultWorkspace,
      options.createDirectory === true,
      directoriesToCreate,
    )
    if (options.defaultAgent !== undefined) {
      if (!(options.defaultAgent in record(draft['agents']))) {
        throw new ConfigError(
          'AGENT_NOT_FOUND',
          `Default agent "${options.defaultAgent}" does not exist.`,
        )
      }
      const defaults = record(draft['defaults'])
      defaults['agentId'] = options.defaultAgent
      draft['defaults'] = defaults
    }
    if (options.mode !== undefined) {
      const mode = parseSecurityMode(options.mode)
      const defaults = record(draft['defaults'])
      defaults['securityMode'] = mode
      draft['defaults'] = defaults
      configureEnabledAgents(draft, mode)
      if (
        mode === 'auto' &&
        context.options.yes !== true &&
        !context.interactive &&
        context.options.dryRun !== true
      ) {
        return emitResult(
          context.io,
          {
            status: 'needs_confirmation',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
            nextSteps: ['Re-run with --yes to approve auto mode.'],
          },
          { json: context.options.json === true, nonInteractive: true },
        )
      }
    }
    if (options.pin !== undefined) {
      applyPin(draft, options.pin)
    }
    applyInvocationFlags(draft, options.invocation)
    applyEndpointFlag(draft, options.endpointUrl)
    applySslCertFlag(draft, options.sslCert)

    let identity = applyIdentityFlags(
      draft,
      options.applicationId,
      options.userId,
    )

    if (context.interactive && context.prompt !== null) {
      const journey = await runSetupPromptJourney({
        prompt: context.prompt,
        draft,
        configPath: context.paths.configPath,
        existingConfig: existingConfig !== undefined,
        detectedAgents: detectAgentKinds(),
        ...(identity.applicationId !== undefined
          ? { applicationId: identity.applicationId }
          : {}),
        allowedUserIds: identity.allowedUserIds,
        allowCreateDirectory: options.createDirectory === true,
        ...(options.tunnelDetector !== undefined
          ? { tunnelDetector: options.tunnelDetector }
          : {}),
        ...(options.deploySkill === true ? { deploySkill: true } : {}),
        ...(options.detectOpenCodeVersion !== undefined
          ? { detectOpenCodeVersion: options.detectOpenCodeVersion }
          : {}),
      })
      if (journey.cancelled) {
        return setupResult(context, 'cancelled', [], {
          changed: false,
          nextSteps: [],
        })
      }
      const mergedDraft = ensureDraftShape(
        journey.draft,
        context.paths.configPath,
      )
      identity = applyIdentityFlags(
        mergedDraft,
        journey.applicationId ?? identity.applicationId,
        journey.allowedUserIds,
      )
      draft['alexa'] = mergedDraft['alexa']
      draft['agents'] = mergedDraft['agents']
      draft['workspaces'] = mergedDraft['workspaces']
      draft['defaults'] = mergedDraft['defaults']
      draft['security'] = mergedDraft['security']
      directoriesToCreate.push(...journey.directoriesToCreate)

      if (
        context.prompt !== null &&
        journey.selectedSections.includes('Echo')
      ) {
        const outbound = record(record(draft['outbound'])['alexa'])
        try {
          const echo = await promptEchoOnboarding({
            prompt: context.prompt,
            draft,
            ...(typeof outbound['binary'] === 'string' &&
            outbound['binary'] !== ''
              ? { binary: outbound['binary'] }
              : {}),
          })
          if (echo.warning !== undefined) {
            context.prompt.log.warn(echo.warning)
          }
        } catch (error) {
          context.prompt.log.warn(
            `Echo onboarding skipped: ${(error as Error).message}`,
          )
        }
      }
    } else {
      const fresh = existingConfig === undefined && existingState === null
      if (fresh && context.options.dryRun !== true) {
        if (!explicitAgentScope || !explicitLocaleScope) {
          throw new ConfigError(
            'SETUP_SCOPE_REQUIRED',
            'Non-interactive first-run setup requires explicit --agent and --locale scope.',
          )
        }
      }
    }

    ensureDefaultAgent(draft)
    validateLocalDraft(draft)
    const workspacePaths = new Set(
      Object.values(record(draft['workspaces']))
        .map((workspace) => record(workspace)['path'])
        .filter((path): path is string => typeof path === 'string'),
    )
    const directoriesToCreateForPlan = directoriesToCreate.filter((path) =>
      workspacePaths.has(path),
    )
    validateWorkspacePaths(draft, directoriesToCreateForPlan)
    const applicationId = identity.applicationId
    const userIds = identity.allowedUserIds

    const deployNonInteractive =
      options.deploySkill === true &&
      context.options.yes === true &&
      context.options.dryRun !== true
    if (deployNonInteractive) {
      return await runNonInteractiveDeploySetup(
        context,
        draft,
        applicationId,
        userIds,
        existingState,
        options,
        directoriesToCreateForPlan,
      )
    }

    if (applicationId !== undefined && userIds.length > 0) {
      return await maybeDeployBeforeFinalize(
        context,
        draft,
        applicationId,
        userIds,
        existingState,
        options,
        directoriesToCreateForPlan,
      )
    }
    return await persistSetupState(
      context,
      draft,
      applicationId,
      userIds,
      existingState,
      {
        requireConfirmation: true,
        directoriesToCreate: directoriesToCreateForPlan,
        amazonMode:
          options.deploySkill === true
            ? 'deploy'
            : context.interactive
              ? 'optional'
              : 'manual',
        afterPersisted: async ({
          draft: currentDraft,
          applicationId: currentApplicationId,
          userIds: currentUserIds,
          state,
          applied,
        }) => {
          const outcome = await maybeDeploySkillForSetup({
            paths: context.paths,
            store: context.store,
            io: context.io,
            prompt: context.prompt,
            interactive: context.interactive,
            yes: context.options.yes === true,
            json: context.options.json === true,
            draft: currentDraft,
            setupState: state,
            ...(currentApplicationId !== undefined
              ? { applicationId: currentApplicationId }
              : {}),
            ...(options.endpointUrl !== undefined
              ? { endpointUrl: options.endpointUrl }
              : {}),
            deployRequested: options.deploySkill === true,
            ...(options.skillEnv !== undefined
              ? { env: options.skillEnv }
              : {}),
            ...(options.skillIsAvailable !== undefined
              ? { isAvailable: options.skillIsAvailable }
              : {}),
            ...(options.skillRunCommand !== undefined
              ? { runCommand: options.skillRunCommand }
              : {}),
            ...(options.skillPublisherFactory !== undefined
              ? { publisherFactory: options.skillPublisherFactory }
              : {}),
            ...(options.tunnelDetector !== undefined
              ? { detectTunnel: options.tunnelDetector }
              : {}),
            ...(options.skillSleep !== undefined
              ? { sleep: options.skillSleep }
              : {}),
            ...(options.skillNow !== undefined
              ? { now: options.skillNow }
              : {}),
          })
          if (outcome.kind === 'skipped') {
            return undefined
          }
          if (outcome.kind === 'deployed') {
            if (currentUserIds.length > 0) {
              return await finalizeSetup(
                context,
                outcome.candidate,
                outcome.result.skillId,
                currentUserIds,
                state,
                {
                  requireConfirmation: false,
                  amazonMode: 'deploy',
                  deployResult: outcome.result,
                },
              )
            }
            const port = Number(record(draft['server'])['port'] ?? 3456)
            return setupResult(
              context,
              'needs_alexa_setup',
              [...applied.actions, ...outcome.actions],
              {
                changed: applied.changed || outcome.actions.length > 0,
                skillPackagePath:
                  outcome.skillPackagePath ?? context.paths.skillPackagePath,
                backupPaths: [...applied.backupPaths, ...outcome.backupPaths],
                nextSteps: [
                  `Alexa skill ${outcome.result.skillId} is deployed and enabled for testing.`,
                  `Endpoint: ${outcome.result.endpointUrl}`,
                  '',
                  'Next steps:',
                  `1. Expose the bridge: tailscale funnel ${String(port)} (or cloudflared tunnel --url http://127.0.0.1:${String(port)}).`,
                  '2. Run: aata setup --resume',
                ],
              },
            )
          }
          if (outcome.kind === 'failed' && outcome.failClosed) {
            return emitResult(
              context.io,
              {
                status: 'error',
                actions: applied.actions,
                changed: applied.changed,
                configPath: context.paths.configPath,
                error: { code: outcome.code, message: outcome.message },
              },
              {
                json: context.options.json === true,
                nonInteractive: true,
              },
            )
          }
          const warning =
            outcome.kind === 'failed'
              ? [
                  `Warning: automatic skill deployment did not finish: ${outcome.message}`,
                  '',
                ]
              : []
          const fallbackNote =
            outcome.kind === 'declined'
              ? [
                  "You can run 'aata skill deploy' later to automate the manual steps.",
                ]
              : []
          return setupResult(context, 'needs_alexa_setup', applied.actions, {
            changed: applied.changed,
            skillPackagePath: context.paths.skillPackagePath,
            backupPaths: applied.backupPaths,
            nextSteps: [
              ...warning,
              ...initialConsoleInstructions(
                rawSettings(currentDraft),
                context.paths.skillPackagePath,
              ),
              ...fallbackNote,
              'When you finish the Alexa Developer Console steps, run: aata setup --resume',
            ],
          })
        },
      },
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

async function runSetupResume(
  context: CommandContext,
  options: SetupCommandOptions,
): Promise<number> {
  const state = loadSetupState(context.paths.setupStatePath)
  if (state === null) {
    return emitResult(
      context.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        error: {
          code: 'SETUP_STATE_NOT_FOUND',
          message: "No resumable setup was found. Run 'aata setup' first.",
        },
      },
      {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      },
    )
  }

  let applicationId = options.applicationId?.trim() || state.applicationId
  if (applicationId === undefined || applicationId === '') {
    if (context.interactive && context.prompt !== null) {
      const answer = await context.prompt.text({
        message: 'Alexa Skill ID (applicationId)',
        validate: (value: string) =>
          value.trim() === '' ? 'The Alexa Skill ID is required.' : undefined,
      })
      if (answer === null) {
        return setupResult(context, 'cancelled', [], { changed: false })
      }
      applicationId = answer.trim()
    } else {
      return emitResult(
        context.io,
        {
          status: 'needs_alexa_setup',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          nextSteps: [
            "Run 'aata setup --resume' in an interactive terminal to enter the Skill ID.",
          ],
        },
        { json: context.options.json === true, nonInteractive: true },
      )
    }
  }

  const draft = ensureDraftShape(state.draft, context.paths.configPath)
  const amazonMode =
    record(draft['alexa'])['publishing'] !== undefined ? 'deploy' : 'manual'
  validateWorkspacePaths(draft, [])
  if (options.sslCert !== undefined) {
    applySslCertFlag(draft, options.sslCert)
  }
  const explicitUserIds = (options.userId ?? [])
    .map((id) => id.trim())
    .filter(Boolean)
  const userIds = [...new Set([...state.allowedUserIds, ...explicitUserIds])]
  if (options.endpointUrl !== undefined) {
    applyEndpointFlag(draft, options.endpointUrl)
  }

  if (userIds.length > 0) {
    return await finalizeSetup(context, draft, applicationId, userIds, state, {
      requireConfirmation: false,
      amazonMode,
    })
  }

  if (context.options.dryRun === true) {
    return emitResult(
      context.io,
      {
        status: 'pairing_required',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        nextSteps: [
          'Dry run: pairing was not started and setup state was not modified.',
          "Run 'aata setup --resume' in an interactive terminal to pair a user.",
        ],
      },
      { json: context.options.json === true, nonInteractive: true },
    )
  }

  if (!context.interactive || context.prompt === null) {
    return emitResult(
      context.io,
      {
        status: 'pairing_required',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        nextSteps: [
          'Pairing requires an interactive terminal and an HTTPS /alexa endpoint.',
          'Run: aata setup --resume',
        ],
      },
      { json: context.options.json === true, nonInteractive: true },
    )
  }

  const alexa = record(draft['alexa'])
  const endpoint = await ensureEndpointUrl({
    ...(typeof alexa['endpointUrl'] === 'string'
      ? { endpointUrl: alexa['endpointUrl'] }
      : {}),
    publicPort: Number(record(draft['server'])['port'] ?? 3456),
    prompt: context.prompt,
    interactive: context.interactive,
    yes: context.options.yes === true,
    ...(options.tunnelDetector !== undefined
      ? { detectTunnel: options.tunnelDetector }
      : {}),
  })
  if (!endpoint.ok) {
    if ('cancelled' in endpoint) {
      return setupResult(context, 'cancelled', [], { changed: false })
    }
    throw new ConfigError(endpoint.code, endpoint.message)
  }
  applyEndpointFlag(draft, endpoint.endpointUrl)

  await saveSetupStateOnly(
    context,
    draft,
    applicationId,
    userIds,
    state,
    'pairing',
  )
  const pairing = await runPairingFlow({
    applicationId,
    host: String(record(draft['server'])['host'] ?? '127.0.0.1'),
    port: Number(record(draft['server'])['port'] ?? 3456),
    prompt: context.prompt,
    ...(options.pairingTimeoutMs !== undefined
      ? { timeoutMs: options.pairingTimeoutMs }
      : {}),
    ...(options.pairingSignatureVerifier !== undefined
      ? { signatureVerifier: options.pairingSignatureVerifier }
      : {}),
    ...(options.pairingTimestampVerifier !== undefined
      ? { timestampVerifier: options.pairingTimestampVerifier }
      : {}),
    ...(options.onPairingListening !== undefined
      ? { onListening: options.onPairingListening }
      : {}),
  })
  if (pairing.status === 'failed') {
    return emitResult(
      context.io,
      errorFromUnknown(context.paths, pairing.error),
      {
        json: context.options.json === true,
        nonInteractive: false,
      },
    )
  }
  if (pairing.status !== 'confirmed') {
    await saveSetupStateOnly(
      context,
      draft,
      applicationId,
      userIds,
      state,
      'console_ready',
    )
    return setupResult(context, 'cancelled', [], { changed: false })
  }

  if (pairing.candidate.deviceId !== undefined) {
    try {
      const bind = await maybeBindEcho({
        prompt: context.prompt,
        draft,
        deviceId: pairing.candidate.deviceId,
      })
      if (bind.warning !== undefined) {
        context.prompt.log.warn(bind.warning)
      }
    } catch (error) {
      context.prompt.log.warn(
        `Echo binding skipped: ${(error as Error).message}`,
      )
    }
  }

  const confirmed = [...new Set([...userIds, pairing.candidate.userId])]
  return await finalizeSetup(context, draft, applicationId, confirmed, state, {
    requireConfirmation: false,
    amazonMode,
  })
}
