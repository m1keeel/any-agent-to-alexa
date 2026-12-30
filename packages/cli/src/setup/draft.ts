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
  normalizeAlexaEndpointUrl,
  normalizeInvocationName,
  type SecurityMode,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  createDefaultRegistry,
  isExecutableAvailable,
  resolveAntigravityBinary,
} from '@any-agent-alexa/drivers'
import { isPlaceholderEndpointUrl } from '@any-agent-alexa/alexa-skill'
import { agentTemplateFor, isAgentKind } from '../catalog/agents.js'
import { isSupportedLocale } from '../catalog/locales.js'
import {
  PLACEHOLDER_ENDPOINT_MESSAGE,
  endpointNormalizationNotice,
  resolveSslCertificateType,
} from './skill.js'
import { cloneRecord, type JsonRecord } from './planner.js'

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

export function enabledAgentIds(draft: JsonRecord): string[] {
  return Object.entries(record(draft['agents']))
    .filter(([, agent]) => record(agent)['enabled'] !== false)
    .map(([id]) => id)
}

export function detectAgentKinds(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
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
      const binary = resolveAntigravityBinary('agy', env)
      if (isExecutableAvailable(binary, env)) {
        detected.add(kind)
      }
      continue
    }
    if (
      template.detectionBinaries.some((binary) =>
        isExecutableAvailable(binary, env),
      )
    ) {
      detected.add(kind)
    }
  }
  return detected
}

export function parseSecurityMode(value: string): SecurityMode {
  const result = SecurityModeSchema.safeParse(value)
  if (!result.success) {
    throw new ConfigError(
      'SECURITY_MODE_INVALID',
      `Invalid security mode "${value}". Expected read-only, confirm-write or auto.`,
    )
  }
  return result.data
}

export function applyPin(draft: JsonRecord, pin: string): void {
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

export function configureEnabledAgents(
  draft: JsonRecord,
  mode: SecurityMode,
): void {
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

export function applyAgentFlags(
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

export function applyLocaleFlags(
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

export function validateWorkspacePath(path: string): void {
  if (existsSync(path) && !statSync(path).isDirectory()) {
    throw new ConfigError(
      'WORKSPACE_PATH_NOT_DIRECTORY',
      `Workspace path is not a directory: ${path}`,
    )
  }
}

export function applyWorkspaceFlags(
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

export function applyInvocationFlags(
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

export function applyEndpointFlag(
  draft: JsonRecord,
  endpointUrl: string | undefined,
): string | undefined {
  if (endpointUrl === undefined) {
    return undefined
  }
  if (isPlaceholderEndpointUrl(endpointUrl)) {
    throw new ConfigError('ENDPOINT_INVALID', PLACEHOLDER_ENDPOINT_MESSAGE)
  }
  const result = AlexaEndpointUrlSchema.safeParse(endpointUrl.trim())
  if (!result.success) {
    throw new ConfigError(
      'ENDPOINT_INVALID',
      result.error.issues[0]?.message ?? 'Invalid endpointUrl.',
    )
  }
  const normalized = normalizeAlexaEndpointUrl(result.data)
  const alexa = record(draft['alexa'])
  alexa['endpointUrl'] = normalized
  draft['alexa'] = alexa
  return endpointNormalizationNotice(endpointUrl, normalized)
}

export function applySslCertFlag(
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

export function applyIdentityFlags(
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

export function ensureExplicitLocales(draft: JsonRecord): void {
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

export function ensureDefaultAgent(draft: JsonRecord): void {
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

export function validateWorkspacePaths(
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

export function validateLocalDraft(draft: JsonRecord): void {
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
