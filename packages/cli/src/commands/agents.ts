import {
  ConfigError,
  type AgentConfig,
  type BridgeConfig,
} from '@any-agent-alexa/core'
import {
  createDefaultRegistry,
  type DriverKind,
} from '@any-agent-alexa/drivers'
import {
  AGENT_TEMPLATES,
  agentTemplateFor,
  isAgentKind,
  normalizeAliases,
  setNestedValue,
  slugifyId,
  type AgentTemplate,
} from '../catalog/agents.js'
import { cloneRecord, type JsonRecord } from '../setup/planner.js'
import { promptAgentConfiguration } from '../setup/prompts.js'
import {
  emitResult,
  createCommandContext,
  errorFromUnknown,
  restartNextSteps,
  runMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'

export interface AgentCommandOptions extends CommandOptions {
  driver?: string
  id?: string
  displayName?: string
  alias?: string[]
  enabled?: boolean
  driverConfig?: string
  command?: string
  model?: string
  profile?: string
  opencodeBinary?: string
  baseUrl?: string
  opencodeVersion?: string
  transport?: string
  hermesBinary?: string
  agyBinary?: string
  effort?: string
  sandbox?: boolean
  httpMode?: string
  bearerTokenEnv?: string
  bearerToken?: string
  authUsername?: string
  authPassword?: string
  autoPermissionMode?: string
  writeSandbox?: string
  arg?: string[]
  env?: string[]
  argsTemplate?: string
  outputMode?: string
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function setIfPresent(
  target: JsonRecord,
  key: string,
  value: string | undefined,
): void {
  if (value !== undefined && value.trim() !== '') {
    setNestedValue(target, key, value.trim())
  }
}

function parseEnv(
  values: readonly string[] | undefined,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const entry of values ?? []) {
    const separator = entry.indexOf('=')
    if (separator <= 0) {
      throw new ConfigError(
        'DRIVER_ENV_INVALID',
        `Invalid --env value "${entry}". Expected KEY=VALUE.`,
      )
    }
    env[entry.slice(0, separator)] = entry.slice(separator + 1)
  }
  return env
}

function applyDriverFlags(
  kind: DriverKind,
  base: JsonRecord,
  options: AgentCommandOptions,
): JsonRecord {
  const config = cloneRecord(base)
  if (
    options.driverConfig !== undefined &&
    options.driverConfig.trim() !== ''
  ) {
    let parsed: unknown
    try {
      parsed = JSON.parse(options.driverConfig)
    } catch (error) {
      throw new ConfigError(
        'DRIVER_CONFIG_INVALID_JSON',
        `--driver-config is not valid JSON: ${(error as Error).message}`,
      )
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      throw new ConfigError(
        'DRIVER_CONFIG_INVALID_JSON',
        '--driver-config must be a JSON object',
      )
    }
    Object.assign(config, parsed as JsonRecord)
  }

  switch (kind) {
    case 'claude-code':
      setIfPresent(config, 'command', options.command)
      setIfPresent(config, 'model', options.model)
      setIfPresent(config, 'autoPermissionMode', options.autoPermissionMode)
      break
    case 'opencode':
      setIfPresent(config, 'opencodeBinary', options.opencodeBinary)
      setIfPresent(config, 'baseUrl', options.baseUrl)
      setIfPresent(config, 'version', options.opencodeVersion)
      setIfPresent(config, 'transport', options.transport)
      setIfPresent(config, 'auth.username', options.authUsername)
      setIfPresent(config, 'auth.password', options.authPassword)
      setIfPresent(config, 'auth.bearerToken', options.bearerToken)
      break
    case 'codex':
      setIfPresent(config, 'command', options.command)
      setIfPresent(config, 'model', options.model)
      setIfPresent(config, 'profile', options.profile)
      setIfPresent(config, 'writeSandbox', options.writeSandbox)
      break
    case 'hermes':
      setIfPresent(config, 'hermesBinary', options.hermesBinary)
      setIfPresent(config, 'transport', options.transport)
      setIfPresent(config, 'profile', options.profile)
      if (options.baseUrl !== undefined && options.baseUrl.trim() !== '') {
        setNestedValue(config, 'http.baseUrl', options.baseUrl.trim())
      }
      break
    case 'antigravity':
      setIfPresent(config, 'agyBinary', options.agyBinary)
      setIfPresent(config, 'model', options.model)
      setIfPresent(config, 'effort', options.effort)
      if (options.sandbox !== undefined) {
        config['sandbox'] = options.sandbox
      }
      if (options.env !== undefined && options.env.length > 0) {
        config['env'] = parseEnv(options.env)
      }
      break
    case 'http-agent':
      setIfPresent(config, 'baseUrl', options.baseUrl)
      setIfPresent(config, 'mode', options.httpMode)
      setIfPresent(config, 'bearerTokenEnv', options.bearerTokenEnv)
      setIfPresent(config, 'model', options.model)
      if (
        options.bearerToken !== undefined &&
        options.bearerToken.trim() !== ''
      ) {
        setNestedValue(config, 'bearerToken', options.bearerToken.trim())
      }
      break
    case 'acp':
      setIfPresent(config, 'command', options.command)
      if (options.arg !== undefined && options.arg.length > 0) {
        config['args'] = options.arg
      }
      if (options.env !== undefined && options.env.length > 0) {
        config['env'] = parseEnv(options.env)
      }
      break
    case 'generic-cli':
      setIfPresent(config, 'command', options.command)
      if (
        options.argsTemplate !== undefined &&
        options.argsTemplate.trim() !== ''
      ) {
        let parsed: unknown
        try {
          parsed = JSON.parse(options.argsTemplate)
        } catch (error) {
          throw new ConfigError(
            'ARGS_TEMPLATE_INVALID',
            `--args-template is not valid JSON: ${(error as Error).message}`,
          )
        }
        if (
          !Array.isArray(parsed) ||
          !parsed.every((item) => typeof item === 'string')
        ) {
          throw new ConfigError(
            'ARGS_TEMPLATE_INVALID',
            '--args-template must be a JSON array of strings',
          )
        }
        config['argsTemplate'] = parsed
      } else if (options.arg !== undefined && options.arg.length > 0) {
        config['argsTemplate'] = options.arg
      }
      setIfPresent(config, 'outputMode', options.outputMode)
      break
  }
  return config
}

function validateDriverConfig(
  kind: DriverKind,
  config: JsonRecord,
): JsonRecord {
  const hadBaseUrl =
    Object.hasOwn(config, 'baseUrl') && config['baseUrl'] !== undefined
  const validated = createDefaultRegistry().validateDriverConfig(kind, config)
  if (kind === 'opencode' && !hadBaseUrl) {
    delete validated['baseUrl']
  }
  return validated
}

function createAgentEntry(
  template: AgentTemplate,
  driverConfig: JsonRecord,
  options: AgentCommandOptions,
): AgentConfig {
  const aliases = normalizeAliases(
    options.alias !== undefined && options.alias.length > 0
      ? options.alias
      : template.defaultAliases,
  )
  return {
    driver: template.kind,
    displayName:
      options.displayName !== undefined && options.displayName.trim() !== ''
        ? options.displayName.trim()
        : template.displayName,
    aliases,
    enabled: options.enabled !== false,
    driverConfig: validateDriverConfig(template.kind, driverConfig),
  }
}

function ensureLoaded(
  ctx: CommandContext,
): { raw: JsonRecord; config: BridgeConfig; sha256: string } | CommandResult {
  try {
    const { loaded, config } = ctx.store.loadValidated()
    return { raw: loaded.raw, config, sha256: loaded.sha256 }
  } catch (error) {
    return errorFromUnknown(ctx.paths, error)
  }
}

function isLoaded(
  value:
    { raw: JsonRecord; config: BridgeConfig; sha256: string } | CommandResult,
): value is { raw: JsonRecord; config: BridgeConfig; sha256: string } {
  return !('status' in value)
}

function enabledAgentEntries(
  config: BridgeConfig,
): Array<[string, AgentConfig]> {
  return Object.entries(config.agents).filter(([, agent]) => agent.enabled)
}

export async function runAgentsList(
  options: CommandOptions = {},
): Promise<number> {
  const ctx = { ...options }
  const context = createCommandContext(ctx)
  const loaded = ensureLoaded(context)
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  const rows = Object.entries(loaded.config.agents).map(([id, agent]) => ({
    id,
    driver: agent.driver,
    displayName: agent.displayName,
    aliases: agent.aliases,
    enabled: agent.enabled,
    default: loaded.config.defaults.agentId === id,
    securityMode: agent.securityMode ?? loaded.config.defaults.securityMode,
  }))
  const human = [
    'ID\tDRIVER\tDISPLAY NAME\tALIASES\tENABLED\tDEFAULT\tSECURITY',
    ...rows.map(
      (row) =>
        `${row.id}\t${row.driver}\t${row.displayName}\t${row.aliases.join(', ')}\t${String(
          row.enabled,
        )}\t${String(row.default)}\t${row.securityMode}`,
    ),
  ]
  return emitResult(
    context.io,
    {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      data: rows,
    },
    {
      json: context.options.json === true,
      humanLines: human,
      nonInteractive: !context.interactive,
    },
  )
}

async function promptAgentIdentity(
  context: CommandContext,
  template: AgentTemplate,
  initialId?: string,
): Promise<{ id: string; displayName: string; aliases: string[] } | null> {
  const prompt = context.prompt
  if (prompt === null) {
    return null
  }
  const agents = record((context.store.load().raw as JsonRecord)['agents'])
  let id = initialId ?? template.defaultId
  if (initialId === undefined) {
    const answer = await prompt.text({
      message: 'Agent id',
      defaultValue: template.defaultId,
      validate: (value: string) => {
        const normalized = slugifyId(value)
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(normalized)) {
          return 'Use lowercase letters, digits, dots, underscores or hyphens.'
        }
        return normalized in agents
          ? 'That agent id already exists.'
          : undefined
      },
    })
    if (answer === null) {
      return null
    }
    id = slugifyId(answer)
  }
  const displayName = await prompt.text({
    message: 'Display name',
    defaultValue: template.displayName,
  })
  if (displayName === null) {
    return null
  }
  const aliases = await prompt.text({
    message: 'Aliases (comma-separated)',
    defaultValue: template.defaultAliases.join(', '),
  })
  if (aliases === null) {
    return null
  }
  return {
    id,
    displayName: displayName.trim() || template.displayName,
    aliases: normalizeAliases(aliases.split(',')),
  }
}

export async function runAgentsAdd(
  options: AgentCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    let kind: DriverKind
    if (options.driver !== undefined) {
      if (!isAgentKind(options.driver)) {
        throw new ConfigError(
          'AGENT_DRIVER_UNKNOWN',
          `Unknown driver "${options.driver}". Expected one of: ${AGENT_TEMPLATES.map(
            (template) => template.kind,
          ).join(', ')}.`,
        )
      }
      kind = options.driver
    } else if (context.prompt !== null) {
      const selected = await context.prompt.select<string>({
        message: 'Agent driver',
        options: AGENT_TEMPLATES.map((template) => ({
          value: template.kind,
          label: template.displayName,
        })),
      })
      if (selected === null || !isAgentKind(selected)) {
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
          },
        )
      }
      kind = selected
    } else {
      throw new ConfigError(
        'AGENT_DRIVER_REQUIRED',
        "Pass a driver, for example 'aata agents add claude-code'.",
      )
    }

    const template = agentTemplateFor(kind)
    let identity: { id: string; displayName: string; aliases: string[] }
    if (context.prompt !== null) {
      const prompted = await promptAgentIdentity(context, template)
      if (prompted === null) {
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
          },
        )
      }
      identity = prompted
    } else {
      identity = {
        id: slugifyId(options.id ?? template.defaultId),
        displayName: options.displayName?.trim() || template.displayName,
        aliases: normalizeAliases(
          options.alias !== undefined && options.alias.length > 0
            ? options.alias
            : template.defaultAliases,
        ),
      }
    }
    if (identity.id in record(loaded.raw['agents'])) {
      throw new ConfigError(
        'AGENT_ID_EXISTS',
        `Agent "${identity.id}" already exists. Use 'aata agents configure ${identity.id}'.`,
      )
    }

    let driverConfig = applyDriverFlags(kind, template.defaultConfig, options)
    if (context.prompt !== null) {
      if (
        !(await promptAgentConfiguration(
          context.prompt,
          template,
          driverConfig,
        ))
      ) {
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
          },
        )
      }
    }
    driverConfig = validateDriverConfig(kind, driverConfig)
    const entry = createAgentEntry(template, driverConfig, {
      ...options,
      displayName: identity.displayName,
      alias: identity.aliases,
    })

    const candidate = cloneRecord(loaded.raw)
    const agents = record(candidate['agents'])
    agents[identity.id] = entry
    candidate['agents'] = agents
    const defaults = record(candidate['defaults'])
    if (typeof defaults['agentId'] !== 'string' || defaults['agentId'] === '') {
      defaults['agentId'] = identity.id
    }
    candidate['defaults'] = defaults

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [
        `Add agent "${identity.id}" (${kind}).`,
        `Default agent: ${String(defaults['agentId'])}`,
      ],
      humanLines: [`Agent "${identity.id}" configured.`],
      nextSteps: restartNextSteps(),
      requireConfirmation: context.interactive,
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runAgentsConfigure(
  agentId: string,
  options: AgentCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const agents = record(loaded.raw['agents'])
    const existing = agents[agentId]
    if (
      existing === null ||
      typeof existing !== 'object' ||
      Array.isArray(existing)
    ) {
      throw new ConfigError(
        'AGENT_NOT_FOUND',
        `Agent "${agentId}" does not exist.`,
      )
    }
    const existingRecord = record(existing)
    const kind = existingRecord['driver']
    if (typeof kind !== 'string' || !isAgentKind(kind)) {
      throw new ConfigError(
        'AGENT_DRIVER_UNKNOWN',
        `Agent "${agentId}" has an unknown driver.`,
      )
    }
    const template = agentTemplateFor(kind)
    let displayName =
      typeof existingRecord['displayName'] === 'string'
        ? existingRecord['displayName']
        : template.displayName
    let aliases = normalizeAliases(
      Array.isArray(existingRecord['aliases'])
        ? existingRecord['aliases'].filter(
            (item): item is string => typeof item === 'string',
          )
        : template.defaultAliases,
    )
    let enabled = existingRecord['enabled'] !== false
    let driverConfig = record(existingRecord['driverConfig'])

    if (context.prompt !== null) {
      const promptedName = await context.prompt.text({
        message: 'Display name',
        defaultValue: displayName,
      })
      if (promptedName === null) {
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
          },
        )
      }
      displayName = promptedName.trim() || displayName
      const promptedAliases = await context.prompt.text({
        message: 'Aliases (comma-separated)',
        defaultValue: aliases.join(', '),
      })
      if (promptedAliases === null) {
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
          },
        )
      }
      aliases = normalizeAliases(promptedAliases.split(','))
      const promptedEnabled = await context.prompt.confirm({
        message: 'Enable this agent?',
        initialValue: enabled,
      })
      if (promptedEnabled === null) {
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
          },
        )
      }
      enabled = promptedEnabled
      if (
        !(await promptAgentConfiguration(
          context.prompt,
          template,
          driverConfig,
        ))
      ) {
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
          },
        )
      }
    }

    displayName = options.displayName?.trim() || displayName
    if (options.alias !== undefined && options.alias.length > 0) {
      aliases = normalizeAliases(options.alias)
    }
    if (options.enabled !== undefined) {
      enabled = options.enabled
    }
    driverConfig = validateDriverConfig(
      kind,
      applyDriverFlags(kind, driverConfig, options),
    )

    if (
      !enabled &&
      enabledAgentEntries(loaded.config).length === 1 &&
      loaded.config.agents[agentId]?.enabled === true
    ) {
      throw new ConfigError(
        'LAST_ENABLED_AGENT',
        'Refusing to disable the last enabled agent. Add or enable another agent first.',
      )
    }

    const candidate = cloneRecord(loaded.raw)
    const candidateAgents = record(candidate['agents'])
    candidateAgents[agentId] = {
      ...existingRecord,
      driver: kind,
      displayName,
      aliases,
      enabled,
      driverConfig,
    }
    candidate['agents'] = candidateAgents

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [`Configure agent "${agentId}" (${kind}).`],
      humanLines: [`Agent "${agentId}" updated.`],
      nextSteps: restartNextSteps(),
      requireConfirmation: context.interactive,
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runAgentsRemove(
  agentId: string,
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const agent = loaded.config.agents[agentId]
    if (agent === undefined) {
      throw new ConfigError(
        'AGENT_NOT_FOUND',
        `Agent "${agentId}" does not exist.`,
      )
    }
    const enabled = enabledAgentEntries(loaded.config)
    if (agent.enabled && enabled.length <= 1) {
      throw new ConfigError(
        'LAST_ENABLED_AGENT',
        'Refusing to remove the last enabled agent. Add or enable another agent first.',
      )
    }
    if (loaded.config.defaults.agentId === agentId) {
      throw new ConfigError(
        'AGENT_IS_DEFAULT',
        `Agent "${agentId}" is the default agent. Select a new default first with 'aata agents default <agentId>'.`,
      )
    }
    for (const [workspaceId, workspace] of Object.entries(
      loaded.config.workspaces,
    )) {
      if (workspace.defaultAgentId === agentId) {
        throw new ConfigError(
          'AGENT_IS_WORKSPACE_DEFAULT',
          `Agent "${agentId}" is the default agent for workspace "${workspaceId}". Select a new workspace default first.`,
        )
      }
    }

    const candidate = cloneRecord(loaded.raw)
    const agents = record(candidate['agents'])
    delete agents[agentId]
    candidate['agents'] = agents
    const workspaces = record(candidate['workspaces'])
    for (const workspace of Object.values(workspaces)) {
      const workspaceRecord = record(workspace)
      const overrides = record(workspaceRecord['securityModeOverrides'])
      delete overrides[agentId]
      workspaceRecord['securityModeOverrides'] = overrides
    }
    candidate['workspaces'] = workspaces

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [
        `Remove agent "${agentId}" and its workspace security overrides.`,
      ],
      humanLines: [`Agent "${agentId}" removed.`],
      nextSteps: restartNextSteps(),
      requireConfirmation: true,
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runAgentsDefault(
  agentId: string,
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const agent = loaded.config.agents[agentId]
    if (agent === undefined) {
      throw new ConfigError(
        'AGENT_NOT_FOUND',
        `Agent "${agentId}" does not exist.`,
      )
    }
    if (!agent.enabled) {
      throw new ConfigError(
        'AGENT_DISABLED',
        `Agent "${agentId}" is disabled. Enable it before making it the default.`,
      )
    }
    const candidate = cloneRecord(loaded.raw)
    const defaults = record(candidate['defaults'])
    defaults['agentId'] = agentId
    candidate['defaults'] = defaults
    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [`Set default agent to "${agentId}".`],
      humanLines: [`Default agent set to "${agentId}".`],
      nextSteps: restartNextSteps(),
      requireConfirmation: false,
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}
