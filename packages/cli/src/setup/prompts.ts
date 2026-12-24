import { existsSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  AlexaEndpointUrlSchema,
  InvocationNamesSchema,
  PIN_FORMAT_REGEX,
  SUPPORTED_LOCALES,
  defaultInvocationName,
  expandHome,
  hashPin,
  normalizeInvocationName,
  type SecurityMode,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import { isPlaceholderEndpointUrl } from '@any-agent-alexa/alexa-skill'
import { detectOpenCodeVersion } from '@any-agent-alexa/drivers'
import { LOCALE_CATALOG, localeLabel } from '../catalog/locales.js'
import {
  AGENT_TEMPLATES,
  agentTemplateFor,
  getNestedValue,
  isAgentKind,
  needsOpenCodeHttp,
  normalizeAliases,
  setNestedValue,
  slugifyId,
  type AgentInteractiveField,
  type AgentPromptContext,
  type AgentTemplate,
} from '../catalog/agents.js'
import type { PromptAdapter } from '../ui/clack.js'
import { cloneRecord, ensureDraftShape, type JsonRecord } from './planner.js'
import { PLACEHOLDER_ENDPOINT_MESSAGE } from './skill.js'
import {
  detectTunnelSuggestion,
  type TunnelDetector,
  type TunnelSuggestion,
} from './tunnel.js'

export type SetupSection =
  | 'Locales'
  | 'Agents'
  | 'Workspaces'
  | 'Security'
  | 'Invocation'
  | 'Endpoint'
  | 'Alexa identity'
  | 'Echo'

export const SETUP_SECTIONS: readonly SetupSection[] = [
  'Locales',
  'Agents',
  'Workspaces',
  'Security',
  'Invocation',
  'Endpoint',
  'Alexa identity',
  'Echo',
]

export interface SetupPromptOptions {
  prompt: PromptAdapter
  draft: JsonRecord
  configPath: string
  existingConfig: boolean
  detectedAgents: ReadonlySet<string>
  applicationId?: string
  allowedUserIds: readonly string[]
  allowCreateDirectory?: boolean
  tunnelDetector?: TunnelDetector
  deploySkill?: boolean
  detectOpenCodeVersion?: typeof detectOpenCodeVersion
}

export interface AgentPromptOptions {
  detectOpenCodeVersion?: typeof detectOpenCodeVersion
}

export interface SetupPromptResult {
  draft: JsonRecord
  applicationId?: string
  allowedUserIds: string[]
  directoriesToCreate: string[]
  cancelled: boolean
  selectedSections: SetupSection[]
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function tryText(
  prompt: PromptAdapter,
  options: Parameters<PromptAdapter['text']>[0],
): Promise<string | null> {
  return prompt.text(options)
}

function validateLocaleInvocation(
  value: string,
  locale: SupportedLocale,
): string | undefined {
  if (value.trim() === '') {
    return 'Enter an invocation name.'
  }
  const result = InvocationNamesSchema.safeParse({ [locale]: value })
  if (result.success) {
    return undefined
  }
  return result.error.issues[0]?.message ?? 'Invalid invocation name.'
}

function validateEndpoint(value: string): string | undefined {
  if (value.trim() === '') {
    return undefined
  }
  if (isPlaceholderEndpointUrl(value)) {
    return PLACEHOLDER_ENDPOINT_MESSAGE
  }
  const result = AlexaEndpointUrlSchema.safeParse(value.trim())
  if (result.success) {
    return undefined
  }
  return result.error.issues[0]?.message ?? 'Invalid endpoint URL.'
}

function parseJsonField(
  value: string,
  required: boolean,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (value.trim() === '') {
    return required
      ? { ok: false, message: 'This value is required.' }
      : { ok: true, value: undefined }
  }
  try {
    return { ok: true, value: JSON.parse(value) as unknown }
  } catch (error) {
    return { ok: false, message: `Invalid JSON: ${(error as Error).message}` }
  }
}

function fieldInitialValue(
  field: AgentInteractiveField,
  config: JsonRecord,
): string {
  const current = getNestedValue(config, field.key)
  if (typeof current === 'string') {
    return current
  }
  if (typeof current === 'number' || typeof current === 'boolean') {
    return String(current)
  }
  return field.defaultValue ?? ''
}

async function promptAgentField(
  prompt: PromptAdapter,
  template: AgentTemplate,
  field: AgentInteractiveField,
  config: JsonRecord,
): Promise<boolean> {
  if (field.kind === 'secret') {
    const current = getNestedValue(config, field.key)
    const answer = await prompt.password({
      message: `${field.label}${current !== undefined ? ' (leave blank to keep current value)' : ''}`,
    })
    if (answer === null) {
      return false
    }
    if (answer.trim() === '') {
      return true
    }
    setNestedValue(config, field.key, answer)
    return true
  }

  if (field.kind === 'enum') {
    const options = field.options ?? []
    const current = fieldInitialValue(field, config)
    const selected = await prompt.select({
      message: field.label,
      options: options.map((option) => ({
        value: option,
        label: option === '' ? '(CLI default)' : option,
      })),
      ...(options.includes(current) ? { initialValue: current } : {}),
    })
    if (selected === null) {
      return false
    }
    if (selected === '') {
      deleteKey(config, field.key)
      return true
    }
    setNestedValue(config, field.key, selected)
    return true
  }

  if (field.kind === 'boolean') {
    const current = getNestedValue(config, field.key)
    const selected = await prompt.confirm({
      message: field.label,
      initialValue: typeof current === 'boolean' ? current : false,
    })
    if (selected === null) {
      return false
    }
    setNestedValue(config, field.key, selected)
    return true
  }

  const current = fieldInitialValue(field, config)
  if (field.kind === 'json') {
    let value = current
    for (;;) {
      const answer = await tryText(prompt, {
        message: field.label,
        ...(value !== '' ? { defaultValue: value } : {}),
        ...(value !== '' ? { placeholder: value } : {}),
        ...(field.required === true
          ? {
              validate: (input: string) => {
                const parsed = parseJsonField(
                  input.trim() === '' && value !== '' ? value : input,
                  true,
                )
                return parsed.ok ? undefined : parsed.message
              },
            }
          : {}),
      })
      if (answer === null) {
        return false
      }
      const parsed = parseJsonField(
        answer.trim() === '' ? current : answer,
        field.required === true,
      )
      if (!parsed.ok) {
        prompt.log.error(parsed.message)
        value = answer
        continue
      }
      if (parsed.value === undefined) {
        deleteKey(config, field.key)
      } else {
        setNestedValue(config, field.key, parsed.value)
      }
      return true
    }
  }

  const placeholder = current !== '' ? current : field.hint
  for (;;) {
    const answer = await tryText(prompt, {
      message: field.label,
      ...(current !== '' ? { defaultValue: current } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(field.required === true
        ? {
            validate: (input: string) =>
              input.trim() === '' && current === ''
                ? 'This value is required.'
                : undefined,
          }
        : {}),
    })
    if (answer === null) {
      return false
    }
    if (answer.trim() === '') {
      if (field.required === true) {
        continue
      }
      deleteKey(config, field.key)
      return true
    }
    setNestedValue(config, field.key, answer.trim())
    return true
  }
}

function deleteKey(target: JsonRecord, key: string): void {
  const segments = key.split('.')
  let current = target
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      return
    }
    current = next as JsonRecord
  }
  const last = segments.at(-1)
  if (last !== undefined) {
    delete current[last]
  }
}

async function promptAgentConfig(
  prompt: PromptAdapter,
  template: AgentTemplate,
  config: JsonRecord,
  options: AgentPromptOptions = {},
): Promise<boolean> {
  const detectVersion = options.detectOpenCodeVersion ?? detectOpenCodeVersion
  const context: AgentPromptContext = {}
  for (const field of template.fields) {
    if (field.when !== undefined && !field.when(config, context)) {
      continue
    }
    const keepGoing = await promptAgentField(prompt, template, field, config)
    if (!keepGoing) {
      return false
    }
    if (template.kind === 'opencode' && field.key === 'opencodeBinary') {
      const binary =
        typeof config['opencodeBinary'] === 'string' &&
        config['opencodeBinary'].trim() !== ''
          ? config['opencodeBinary'].trim()
          : 'opencode'
      try {
        const detection = await detectVersion(binary)
        if (detection.ok) {
          context.detectedOpenCodeMajor = detection.major
          prompt.log.info(
            `Detected OpenCode ${detection.version} (${
              detection.major === 2 ? 'ACP over stdio' : 'HTTP server'
            })`,
          )
        }
      } catch {
        // Version detection is best-effort; unknown binaries keep the HTTP fallback prompts.
      }
    }
  }
  if (template.kind === 'opencode' && !needsOpenCodeHttp(config, context)) {
    delete config['baseUrl']
    delete config['auth']
  }
  if (template.kind === 'hermes' && config['transport'] !== 'http') {
    deleteKey(config, 'http.baseUrl')
    const http = config['http']
    if (
      http !== null &&
      typeof http === 'object' &&
      !Array.isArray(http) &&
      Object.keys(http as JsonRecord).length === 0
    ) {
      delete config['http']
    }
  }
  return true
}

export async function promptAgentConfiguration(
  prompt: PromptAdapter,
  template: AgentTemplate,
  config: JsonRecord,
  options: AgentPromptOptions = {},
): Promise<boolean> {
  return await promptAgentConfig(prompt, template, config, options)
}

function findAgentByKind(
  agents: JsonRecord,
  kind: string,
): { id: string; config: JsonRecord } | undefined {
  for (const [id, value] of Object.entries(agents)) {
    const config = record(value)
    if (config['driver'] === kind) {
      return { id, config }
    }
  }
  return undefined
}

function uniqueAgentId(agents: JsonRecord, template: AgentTemplate): string {
  let id = template.defaultId
  let index = 2
  while (id in agents) {
    id = `${template.defaultId}-${String(index)}`
    index += 1
  }
  return id
}

function defaultAgentId(draft: JsonRecord): string | undefined {
  const defaults = record(draft['defaults'])
  return typeof defaults['agentId'] === 'string'
    ? defaults['agentId']
    : undefined
}

function defaultWorkspaceId(draft: JsonRecord): string | undefined {
  const defaults = record(draft['defaults'])
  return typeof defaults['workspaceId'] === 'string'
    ? defaults['workspaceId']
    : undefined
}

function enabledAgents(
  draft: JsonRecord,
): Array<{ id: string; config: JsonRecord }> {
  return Object.entries(record(draft['agents']))
    .map(([id, value]) => ({ id, config: record(value) }))
    .filter(({ config }) => config['enabled'] !== false)
}

async function selectSections(
  prompt: PromptAdapter,
): Promise<SetupSection[] | null> {
  return await prompt.multiselect<SetupSection>({
    message: 'Which sections do you want to review?',
    options: SETUP_SECTIONS.map((section) => ({
      value: section,
      label: section,
    })),
    initialValues: SETUP_SECTIONS,
    required: false,
  })
}

async function promptLocales(
  prompt: PromptAdapter,
  draft: JsonRecord,
): Promise<boolean> {
  const alexa = record(draft['alexa'])
  const currentDefault =
    typeof alexa['defaultLocale'] === 'string'
      ? alexa['defaultLocale']
      : 'es-ES'
  const current = Array.isArray(alexa['enabledLocales'])
    ? arrayOfStrings(alexa['enabledLocales'])
    : [currentDefault]
  const selected = await prompt.multiselect({
    message: 'Alexa locales to enable',
    options: LOCALE_CATALOG.map((entry) => ({
      value: entry.locale,
      label: entry.label,
    })),
    initialValues: current.filter((locale): locale is SupportedLocale =>
      (SUPPORTED_LOCALES as readonly string[]).includes(locale),
    ),
    required: true,
  })
  if (selected === null || selected.length === 0) {
    return false
  }
  const defaultLocale = await prompt.select<SupportedLocale>({
    message: 'Default Alexa locale',
    options: selected.map((locale) => ({
      value: locale,
      label: localeLabel(locale),
    })),
    initialValue: selected.includes(currentDefault as SupportedLocale)
      ? (currentDefault as SupportedLocale)
      : selected[0]!,
  })
  if (defaultLocale === null) {
    return false
  }
  alexa['enabledLocales'] = selected
  alexa['defaultLocale'] = defaultLocale

  const names = record(alexa['invocationNames'])
  for (const key of Object.keys(names)) {
    if (!selected.includes(key as SupportedLocale)) {
      delete names[key]
    }
  }
  alexa['invocationNames'] = names
  draft['alexa'] = alexa
  return true
}

async function promptAgents(
  prompt: PromptAdapter,
  draft: JsonRecord,
  detectedAgents: ReadonlySet<string>,
  agentOptions: AgentPromptOptions = {},
): Promise<boolean> {
  const agents = record(draft['agents'])
  const currentEnabled = Object.entries(agents)
    .map(([id, value]) => ({ id, config: record(value) }))
    .filter(({ config }) => config['enabled'] !== false)
  const currentKinds = new Set(
    currentEnabled.map(({ config }) => String(config['driver'])),
  )
  const options = AGENT_TEMPLATES.map((template) => ({
    value: template.kind,
    label: template.displayName,
    ...(currentKinds.has(template.kind)
      ? { hint: 'configured' }
      : detectedAgents.has(template.kind)
        ? { hint: 'detected' }
        : template.note !== undefined
          ? { hint: template.note }
          : {}),
  }))
  const initialKinds =
    Object.keys(agents).length === 0
      ? AGENT_TEMPLATES.map((template) => template.kind).filter((kind) =>
          detectedAgents.has(kind),
        )
      : [...currentKinds].filter(isAgentKind)
  const selected = await prompt.multiselect({
    message: 'Agent drivers to enable',
    options,
    initialValues: initialKinds,
    required: true,
  })
  if (selected === null || selected.length === 0) {
    return false
  }

  const selectedSet = new Set<string>(selected)
  const selectedAgentIds: string[] = []

  for (const kind of selected) {
    const template = agentTemplateFor(kind)
    const existing = findAgentByKind(agents, kind)
    let id: string
    let config: JsonRecord
    if (existing !== undefined) {
      id = existing.id
      config = cloneRecord(existing.config)
    } else {
      id = uniqueAgentId(agents, template)
      config = {
        driver: kind,
        displayName: template.displayName,
        aliases: template.defaultAliases,
        enabled: true,
        driverConfig: cloneRecord(template.defaultConfig),
      }
    }
    config['driver'] = kind
    config['displayName'] =
      typeof config['displayName'] === 'string' && config['displayName'] !== ''
        ? config['displayName']
        : template.displayName
    config['aliases'] = normalizeAliases(
      arrayOfStrings(config['aliases']).length > 0
        ? arrayOfStrings(config['aliases'])
        : template.defaultAliases,
    )
    config['enabled'] = true
    config['driverConfig'] = record(config['driverConfig'])

    const configured = await promptAgentConfig(
      prompt,
      template,
      config['driverConfig'] as JsonRecord,
      agentOptions,
    )
    if (!configured) {
      return false
    }
    agents[id] = config
    selectedAgentIds.push(id)
  }

  for (const [id, value] of Object.entries(agents)) {
    const config = record(value)
    if (!selectedSet.has(String(config['driver']))) {
      config['enabled'] = false
      agents[id] = config
    }
  }
  draft['agents'] = agents

  const currentDefault = defaultAgentId(draft)
  const defaultId = await prompt.select({
    message: 'Default agent',
    options: selectedAgentIds.map((id) => ({
      value: id,
      label: `${String(record(agents[id])['displayName'] ?? id)} (${id})`,
    })),
    initialValue:
      currentDefault !== undefined && selectedAgentIds.includes(currentDefault)
        ? currentDefault
        : selectedAgentIds[0]!,
  })
  if (defaultId === null) {
    return false
  }
  const defaults = record(draft['defaults'])
  defaults['agentId'] = defaultId
  draft['defaults'] = defaults
  return true
}

function promptPath(
  prompt: PromptAdapter,
  message: string,
  initial: string,
): Promise<string | null> {
  return prompt.text({
    message,
    ...(initial !== '' ? { defaultValue: initial } : {}),
    placeholder: initial !== '' ? initial : '~/projects/my-app',
    validate: (value: string) => {
      if (value.trim() === '') {
        return 'Enter a directory path.'
      }
      return undefined
    },
  })
}

async function resolveWorkspacePath(
  prompt: PromptAdapter,
  initial: string,
  directoriesToCreate: string[],
  allowCreateDirectory: boolean,
): Promise<string | null> {
  let current = initial
  for (;;) {
    const answer = await promptPath(prompt, 'Workspace directory', current)
    if (answer === null) {
      return null
    }
    const absolute = resolve(expandHome(answer.trim()))
    current = absolute
    if (existsSync(absolute)) {
      if (statSync(absolute).isDirectory()) {
        return absolute
      }
      prompt.log.error(`Path is not a directory: ${absolute}`)
      continue
    }
    const create = allowCreateDirectory
      ? true
      : await prompt.confirm({
          message: `Directory does not exist. Create an empty directory at ${absolute}?`,
          initialValue: false,
        })
    if (create === null) {
      return null
    }
    if (!create) {
      prompt.log.warn(
        'Choose an existing directory or allow AATA to create an empty one.',
      )
      continue
    }
    directoriesToCreate.push(absolute)
    return absolute
  }
}

function uniqueWorkspaceId(workspaces: JsonRecord, base: string): string {
  const normalized = slugifyId(base)
  let id = normalized
  let index = 2
  while (id in workspaces) {
    id = `${normalized}-${String(index)}`
    index += 1
  }
  return id
}

async function promptWorkspaceFields(
  prompt: PromptAdapter,
  draft: JsonRecord,
  existingId: string | undefined,
  directoriesToCreate: string[],
  allowCreateDirectory: boolean,
): Promise<{ id: string; workspace: JsonRecord } | null> {
  const workspaces = record(draft['workspaces'])
  const existing =
    existingId !== undefined ? record(workspaces[existingId]) : {}
  const pathAnswer = await resolveWorkspacePath(
    prompt,
    typeof existing['path'] === 'string' ? existing['path'] : '',
    directoriesToCreate,
    allowCreateDirectory,
  )
  if (pathAnswer === null) {
    return null
  }

  let id = existingId
  if (id === undefined) {
    const suggested = uniqueWorkspaceId(workspaces, basename(pathAnswer))
    const answer = await prompt.text({
      message: 'Workspace id',
      defaultValue: suggested,
      placeholder: suggested,
      validate: (value: string) => {
        const candidate = value.trim() === '' ? suggested : value.trim()
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(candidate)) {
          return 'Use lowercase letters, digits, dots, underscores or hyphens.'
        }
        return candidate in workspaces
          ? 'That workspace id already exists.'
          : undefined
      },
    })
    if (answer === null) {
      return null
    }
    id = slugifyId(answer.trim() === '' ? suggested : answer)
  }

  const displayNameDefault =
    typeof existing['displayName'] === 'string' &&
    existing['displayName'] !== ''
      ? existing['displayName']
      : basename(pathAnswer) || 'Workspace'
  const displayName = await prompt.text({
    message: 'Workspace display name',
    defaultValue: displayNameDefault,
    placeholder: displayNameDefault,
  })
  if (displayName === null) {
    return null
  }

  const existingAliases = arrayOfStrings(existing['aliases']).join(', ')
  const aliases = await prompt.text({
    message: 'Workspace aliases (comma-separated)',
    defaultValue: existingAliases,
    placeholder: existingAliases !== '' ? existingAliases : 'backend, api',
  })
  if (aliases === null) {
    return null
  }

  const agents = enabledAgents(draft)
  const currentDefaultAgent =
    typeof existing['defaultAgentId'] === 'string'
      ? existing['defaultAgentId']
      : undefined
  let defaultAgentId = currentDefaultAgent
  if (agents.length > 0) {
    const selected = await prompt.select({
      message: 'Default agent for this workspace',
      options: [
        ...agents.map(({ id: agentId, config }) => ({
          value: agentId,
          label: `${String(config['displayName'] ?? agentId)} (${agentId})`,
        })),
        { value: '__none__', label: 'No workspace-specific default' },
      ],
      initialValue:
        currentDefaultAgent !== undefined &&
        agents.some(({ id: agentId }) => agentId === currentDefaultAgent)
          ? currentDefaultAgent
          : '__none__',
    })
    if (selected === null) {
      return null
    }
    defaultAgentId = selected === '__none__' ? undefined : selected
  }

  const workspace: JsonRecord = {
    path: pathAnswer,
    displayName: displayName.trim() || basename(pathAnswer) || 'Workspace',
    aliases: normalizeAliases(aliases.split(',')),
    securityModeOverrides: record(existing['securityModeOverrides']),
  }
  if (defaultAgentId !== undefined) {
    workspace['defaultAgentId'] = defaultAgentId
  }
  return {
    id: id ?? uniqueWorkspaceId(workspaces, basename(pathAnswer)),
    workspace,
  }
}

async function promptWorkspaces(
  prompt: PromptAdapter,
  draft: JsonRecord,
  directoriesToCreate: string[],
  allowCreateDirectory: boolean,
): Promise<boolean> {
  const workspaces = record(draft['workspaces'])
  const ids = Object.keys(workspaces)
  if (ids.length > 0) {
    const keep = await prompt.multiselect({
      message: 'Workspaces to keep',
      options: ids.map((id) => ({
        value: id,
        label: `${String(record(workspaces[id])['displayName'] ?? id)} (${id})`,
      })),
      initialValues: ids,
      required: false,
    })
    if (keep === null) {
      return false
    }
    for (const id of ids) {
      if (!keep.includes(id)) {
        delete workspaces[id]
      }
    }
  }

  const currentIds = Object.keys(workspaces)
  for (const id of currentIds) {
    const updated = await promptWorkspaceFields(
      prompt,
      draft,
      id,
      directoriesToCreate,
      allowCreateDirectory,
    )
    if (updated === null) {
      return false
    }
    workspaces[updated.id] = updated.workspace
    if (updated.id !== id) {
      delete workspaces[id]
    }
  }

  let addMore = false
  if (currentIds.length === 0) {
    const addFirst = await prompt.confirm({
      message: 'Add a workspace?',
      initialValue: false,
    })
    if (addFirst === null) {
      return false
    }
    addMore = addFirst
  } else {
    const addAnother = await prompt.confirm({
      message: 'Add another workspace?',
      initialValue: false,
    })
    if (addAnother === null) {
      return false
    }
    addMore = addAnother
  }
  while (addMore) {
    const updated = await promptWorkspaceFields(
      prompt,
      draft,
      undefined,
      directoriesToCreate,
      allowCreateDirectory,
    )
    if (updated === null) {
      return false
    }
    workspaces[updated.id] = updated.workspace
    const again = await prompt.confirm({
      message: 'Add another workspace?',
      initialValue: false,
    })
    if (again === null) {
      return false
    }
    addMore = again
  }
  draft['workspaces'] = workspaces

  const defaults = record(draft['defaults'])
  const currentDefault = defaultWorkspaceId(draft)
  const available = Object.keys(workspaces)
  if (available.length > 0) {
    const chosen = await prompt.select({
      message: 'Default workspace',
      options: [
        ...available.map((id) => ({
          value: id,
          label: `${String(record(workspaces[id])['displayName'] ?? id)} (${id})`,
        })),
        { value: '__none__', label: 'No default workspace' },
      ],
      initialValue:
        currentDefault !== undefined && available.includes(currentDefault)
          ? currentDefault
          : '__none__',
    })
    if (chosen === null) {
      return false
    }
    if (chosen === '__none__') {
      delete defaults['workspaceId']
    } else {
      defaults['workspaceId'] = chosen
    }
  } else {
    delete defaults['workspaceId']
  }
  draft['defaults'] = defaults
  return true
}

export const SECURITY_MODE_DESCRIPTIONS: Readonly<
  Record<SecurityMode, string>
> = {
  'read-only':
    'Reads, search and analysis work; writes and terminal execution are blocked.',
  'confirm-write': 'Write jobs require a verbal PIN before they run.',
  auto: 'Writes are allowed without a PIN; this is the least restrictive mode.',
}

export async function promptSecurityMode(
  prompt: PromptAdapter,
  initial: SecurityMode,
): Promise<SecurityMode | null> {
  return await prompt.select<SecurityMode>({
    message: 'Default security mode',
    options: (['read-only', 'confirm-write', 'auto'] as const).map((mode) => ({
      value: mode,
      label: `${mode} — ${SECURITY_MODE_DESCRIPTIONS[mode]}`,
    })),
    initialValue: initial,
  })
}

export async function promptPinTwice(
  prompt: PromptAdapter,
  message = 'Enter a 4-digit verbal PIN',
): Promise<string | null> {
  const validate = (value: string): string | undefined =>
    PIN_FORMAT_REGEX.test(value) ? undefined : 'Enter exactly 4 ASCII digits.'
  const first = await prompt.password({ message, validate })
  if (first === null) {
    return null
  }
  const second = await prompt.password({
    message: 'Confirm the 4-digit verbal PIN',
    validate,
  })
  if (second === null) {
    return null
  }
  if (first !== second) {
    prompt.log.error('The PIN entries did not match. Try again.')
    return await promptPinTwice(prompt, message)
  }
  return first
}

async function promptSecurity(
  prompt: PromptAdapter,
  draft: JsonRecord,
): Promise<{ ok: boolean }> {
  const defaults = record(draft['defaults'])
  const current =
    defaults['securityMode'] === 'confirm-write' ||
    defaults['securityMode'] === 'auto'
      ? defaults['securityMode']
      : 'read-only'
  const mode = await promptSecurityMode(prompt, current)
  if (mode === null) {
    return { ok: false }
  }
  if (mode === 'confirm-write') {
    const security = record(draft['security'])
    const hasPin =
      typeof security['pinHash'] === 'string' &&
      typeof security['pinSalt'] === 'string'
    if (!hasPin) {
      const entered = await promptPinTwice(prompt)
      if (entered === null) {
        return { ok: false }
      }
      draft['security'] = { ...security, ...hashPin(entered) }
    }
  }
  if (mode === 'auto') {
    const confirmed = await prompt.confirm({
      message:
        'Auto mode allows writes without a PIN. Continue with auto mode?',
      initialValue: false,
    })
    if (confirmed !== true) {
      return { ok: false }
    }
  }
  defaults['securityMode'] = mode
  draft['defaults'] = defaults
  const agents = record(draft['agents'])
  for (const { id, config } of enabledAgents(draft)) {
    config['securityMode'] = mode
    agents[id] = config
  }
  draft['agents'] = agents
  return { ok: true }
}

async function promptInvocations(
  prompt: PromptAdapter,
  draft: JsonRecord,
): Promise<boolean> {
  const alexa = record(draft['alexa'])
  const locales = arrayOfStrings(alexa['enabledLocales']) as SupportedLocale[]
  const names = record(alexa['invocationNames'])
  prompt.note(
    'Invocation names use 2–6 lowercase words (no "alexa", "echo", or "skill"). Press Enter to accept the shown default.',
    'Invocation names',
  )
  for (const locale of locales) {
    const current =
      typeof names[locale] === 'string'
        ? (names[locale] as string)
        : defaultInvocationName(locale)
    const answer = await prompt.text({
      message: `Invocation name for ${locale}`,
      defaultValue: current,
      placeholder: current,
      validate: (value: string) =>
        validateLocaleInvocation(value.trim() === '' ? current : value, locale),
    })
    if (answer === null) {
      return false
    }
    const resolved = answer.trim() === '' ? current : answer
    const normalized = normalizeInvocationName(resolved)
    if (normalized === defaultInvocationName(locale)) {
      delete names[locale]
    } else {
      names[locale] = normalized
    }
  }
  alexa['invocationNames'] = names
  draft['alexa'] = alexa
  return true
}

async function promptEndpoint(
  prompt: PromptAdapter,
  draft: JsonRecord,
  tunnelDetector?: TunnelDetector,
): Promise<boolean> {
  const alexa = record(draft['alexa'])
  const current =
    typeof alexa['endpointUrl'] === 'string' ? alexa['endpointUrl'] : ''
  const server = record(draft['server'])
  const configuredPort =
    typeof server['port'] === 'number' ? server['port'] : 3456
  const detect = tunnelDetector ?? detectTunnelSuggestion
  let tunnel: TunnelSuggestion | undefined
  try {
    tunnel = await detect(configuredPort)
  } catch {
    tunnel = undefined
  }
  if (tunnel !== undefined) {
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
  }
  const suggested =
    current !== ''
      ? current
      : tunnel?.kind === 'tailscale'
        ? tunnel.suggestedEndpointUrl
        : ''
  const answer = await prompt.text({
    message:
      'Public HTTPS endpoint ending in /alexa (leave blank if not known yet)',
    ...(suggested !== '' ? { defaultValue: suggested } : {}),
    placeholder:
      suggested !== '' ? suggested : 'https://your-host.example/alexa',
    validate: (value: string) =>
      validateEndpoint(
        value.trim() === '' && suggested !== '' ? suggested : value,
      ),
  })
  if (answer === null) {
    return false
  }
  const resolvedAnswer =
    answer.trim() === '' && suggested !== '' ? suggested : answer
  if (resolvedAnswer.trim() === '') {
    delete alexa['endpointUrl']
  } else {
    const result = AlexaEndpointUrlSchema.safeParse(resolvedAnswer.trim())
    if (isPlaceholderEndpointUrl(resolvedAnswer)) {
      prompt.log.error(PLACEHOLDER_ENDPOINT_MESSAGE)
      return false
    }
    if (!result.success) {
      prompt.log.error(
        result.error.issues[0]?.message ?? 'Invalid endpoint URL.',
      )
      return false
    }
    alexa['endpointUrl'] = result.data
  }
  draft['alexa'] = alexa
  return true
}

async function promptAlexaIdentity(
  prompt: PromptAdapter,
  initialApplicationId: string | undefined,
  initialUserIds: readonly string[],
): Promise<{ applicationId?: string; allowedUserIds: string[] } | null> {
  const applicationId = await prompt.text({
    message: 'Alexa Skill ID (applicationId)',
    ...(initialApplicationId !== undefined && initialApplicationId !== ''
      ? { defaultValue: initialApplicationId }
      : {}),
    placeholder:
      initialApplicationId !== undefined && initialApplicationId !== ''
        ? initialApplicationId
        : 'amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    validate: (value: string) =>
      value.trim() === '' &&
      (initialApplicationId === undefined || initialApplicationId === '')
        ? 'The Alexa Skill ID is required.'
        : undefined,
  })
  if (applicationId === null) {
    return null
  }
  const userIdsDefault = initialUserIds.join(', ')
  const userIds = await prompt.text({
    message: 'Allowed Alexa user IDs (comma-separated)',
    ...(initialUserIds.length > 0
      ? { defaultValue: initialUserIds.join(', ') }
      : {}),
    placeholder:
      initialUserIds.length > 0
        ? initialUserIds.join(', ')
        : 'amzn1.ask.account.XXXX',
    validate: (value: string) => {
      const candidate = value.trim() === '' ? userIdsDefault : value
      return candidate
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean).length === 0
        ? 'At least one Alexa user ID is required.'
        : undefined
    },
  })
  if (userIds === null) {
    return null
  }
  const resolvedApplicationId =
    applicationId.trim() === '' && initialApplicationId !== undefined
      ? initialApplicationId
      : applicationId.trim()
  const resolvedUserIds =
    userIds.trim() === '' && userIdsDefault !== '' ? userIdsDefault : userIds
  return {
    applicationId: resolvedApplicationId,
    allowedUserIds: [
      ...new Set(
        resolvedUserIds
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ],
  }
}

export async function runSetupPromptJourney(
  options: SetupPromptOptions,
): Promise<SetupPromptResult> {
  const draft = ensureDraftShape(cloneRecord(options.draft), options.configPath)
  const directoriesToCreate: string[] = []
  const prompt = options.prompt

  prompt.intro('AATA setup')
  prompt.log.info(
    options.deploySkill === true
      ? 'AATA reviews local changes before applying them. The Alexa skill can then be deployed automatically via ask-cli.'
      : 'AATA reviews local changes before applying them. Afterward you can deploy the Alexa skill via ask-cli or use the manual console steps.',
  )

  let sections: SetupSection[] = [...SETUP_SECTIONS]
  if (options.existingConfig) {
    const existing = record(draft['alexa'])
    const echo = record(record(draft['outbound'])['alexa'])
    const echoEnabled = echo['enabled'] === true
    const echoMode =
      typeof echo['mode'] === 'string' ? (echo['mode'] as string) : 'speak'
    const echoDevice =
      typeof echo['defaultDevice'] === 'string' && echo['defaultDevice'] !== ''
        ? (echo['defaultDevice'] as string)
        : echoMode === 'announce'
          ? 'all devices'
          : '(none)'
    prompt.note(
      [
        `Config: ${options.configPath}`,
        `Locales: ${arrayOfStrings(existing['enabledLocales']).join(', ') || String(existing['defaultLocale'] ?? 'es-ES')}`,
        `Agents: ${Object.keys(record(draft['agents'])).join(', ') || '(none)'}`,
        `Workspaces: ${Object.keys(record(draft['workspaces'])).join(', ') || '(none)'}`,
        `Echo: ${echoEnabled ? `enabled (${echoMode}, default device: ${echoDevice})` : 'disabled'}`,
      ].join('\n'),
      'Current configuration',
    )
    const selected = await selectSections(prompt)
    if (selected === null) {
      return {
        draft,
        allowedUserIds: [...options.allowedUserIds],
        directoriesToCreate,
        cancelled: true,
        selectedSections: [...sections],
      }
    }
    sections = selected
  }

  if (sections.includes('Locales') && !(await promptLocales(prompt, draft))) {
    return {
      draft,
      allowedUserIds: [...options.allowedUserIds],
      directoriesToCreate,
      cancelled: true,
      selectedSections: [...sections],
    }
  }
  if (
    sections.includes('Agents') &&
    !(await promptAgents(
      prompt,
      draft,
      options.detectedAgents,
      options.detectOpenCodeVersion !== undefined
        ? { detectOpenCodeVersion: options.detectOpenCodeVersion }
        : {},
    ))
  ) {
    return {
      draft,
      allowedUserIds: [...options.allowedUserIds],
      directoriesToCreate,
      cancelled: true,
      selectedSections: [...sections],
    }
  }
  if (
    sections.includes('Workspaces') &&
    !(await promptWorkspaces(
      prompt,
      draft,
      directoriesToCreate,
      options.allowCreateDirectory === true,
    ))
  ) {
    return {
      draft,
      allowedUserIds: [...options.allowedUserIds],
      directoriesToCreate,
      cancelled: true,
      selectedSections: [...sections],
    }
  }
  if (sections.includes('Security')) {
    const security = await promptSecurity(prompt, draft)
    if (!security.ok) {
      return {
        draft,
        allowedUserIds: [...options.allowedUserIds],
        directoriesToCreate,
        cancelled: true,
        selectedSections: [...sections],
      }
    }
  }
  if (
    sections.includes('Invocation') &&
    !(await promptInvocations(prompt, draft))
  ) {
    return {
      draft,
      allowedUserIds: [...options.allowedUserIds],
      directoriesToCreate,
      cancelled: true,
      selectedSections: [...sections],
    }
  }
  if (
    sections.includes('Endpoint') &&
    !(await promptEndpoint(prompt, draft, options.tunnelDetector))
  ) {
    return {
      draft,
      allowedUserIds: [...options.allowedUserIds],
      directoriesToCreate,
      cancelled: true,
      selectedSections: [...sections],
    }
  }

  let applicationId = options.applicationId
  let allowedUserIds = [...options.allowedUserIds]
  if (sections.includes('Alexa identity')) {
    if (
      options.existingConfig ||
      applicationId !== undefined ||
      allowedUserIds.length > 0
    ) {
      const identity = await promptAlexaIdentity(
        prompt,
        applicationId,
        allowedUserIds,
      )
      if (identity === null) {
        return {
          draft,
          allowedUserIds,
          directoriesToCreate,
          cancelled: true,
          selectedSections: [...sections],
        }
      }
      applicationId = identity.applicationId
      allowedUserIds = identity.allowedUserIds
    } else {
      const knowsIds = await prompt.confirm({
        message: 'Do you already know your Alexa Skill ID and user ID?',
        initialValue: false,
      })
      if (knowsIds === null) {
        return {
          draft,
          allowedUserIds,
          directoriesToCreate,
          cancelled: true,
          selectedSections: [...sections],
        }
      }
      if (knowsIds) {
        const identity = await promptAlexaIdentity(prompt, undefined, [])
        if (identity === null) {
          return {
            draft,
            allowedUserIds,
            directoriesToCreate,
            cancelled: true,
            selectedSections: [...sections],
          }
        }
        applicationId = identity.applicationId
        allowedUserIds = identity.allowedUserIds
      }
    }
  }

  const security = record(draft['security'])
  if (
    record(draft['defaults'])['securityMode'] === 'confirm-write' &&
    !(
      typeof security['pinHash'] === 'string' &&
      typeof security['pinSalt'] === 'string'
    )
  ) {
    const pin = await promptPinTwice(prompt)
    if (pin === null) {
      return {
        draft,
        allowedUserIds,
        directoriesToCreate,
        cancelled: true,
        selectedSections: [...sections],
      }
    }
    draft['security'] = { ...security, ...hashPin(pin) }
  }

  return {
    draft,
    ...(applicationId !== undefined ? { applicationId } : {}),
    allowedUserIds,
    directoriesToCreate,
    cancelled: false,
    selectedSections: [...sections],
  }
}
