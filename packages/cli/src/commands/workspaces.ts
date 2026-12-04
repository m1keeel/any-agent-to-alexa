import { existsSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  ConfigError,
  SecurityModeSchema,
  expandHome,
  type BridgeConfig,
  type SecurityMode,
  type WorkspaceConfig,
} from '@any-agent-alexa/core'
import { normalizeAliases, slugifyId } from '../catalog/agents.js'
import { cloneRecord, type JsonRecord } from '../setup/planner.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  restartNextSteps,
  runMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'

export interface WorkspaceCommandOptions extends CommandOptions {
  id?: string
  path?: string
  displayName?: string
  alias?: string[]
  defaultAgent?: string
  createDirectory?: boolean
  override?: string[]
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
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

function enabledAgents(config: BridgeConfig): Array<[string, string]> {
  return Object.entries(config.agents)
    .filter(([, agent]) => agent.enabled)
    .map(([id, agent]) => [id, agent.displayName])
}

function parseOverrides(
  values: readonly string[] | undefined,
  config: BridgeConfig,
): Record<string, SecurityMode> {
  const overrides: Record<string, SecurityMode> = {}
  for (const value of values ?? []) {
    const separator = value.indexOf('=')
    if (separator <= 0) {
      throw new ConfigError(
        'WORKSPACE_OVERRIDE_INVALID',
        `Invalid --override "${value}". Expected agent=mode.`,
      )
    }
    const agentId = value.slice(0, separator).trim()
    const modeValue = value.slice(separator + 1).trim()
    const mode = SecurityModeSchema.safeParse(modeValue)
    if (!mode.success) {
      throw new ConfigError(
        'WORKSPACE_OVERRIDE_INVALID',
        `Invalid security mode "${modeValue}" for agent "${agentId}".`,
      )
    }
    if (!(agentId in config.agents)) {
      throw new ConfigError(
        'WORKSPACE_OVERRIDE_UNKNOWN_AGENT',
        `Workspace override references unknown agent "${agentId}".`,
      )
    }
    overrides[agentId] = mode.data
  }
  return overrides
}

function validateWorkspaceDefaultAgent(
  config: BridgeConfig,
  defaultAgentId: string | undefined,
): void {
  if (defaultAgentId === undefined) {
    return
  }
  const agent = config.agents[defaultAgentId]
  if (agent === undefined) {
    throw new ConfigError(
      'WORKSPACE_DEFAULT_AGENT_UNKNOWN',
      `defaultAgentId "${defaultAgentId}" is not a configured agent.`,
    )
  }
  if (!agent.enabled) {
    throw new ConfigError(
      'WORKSPACE_DEFAULT_AGENT_DISABLED',
      `defaultAgentId "${defaultAgentId}" is disabled. Enable it first.`,
    )
  }
}

function validateWorkspacePath(path: string): void {
  if (existsSync(path) && !statSync(path).isDirectory()) {
    throw new ConfigError(
      'WORKSPACE_PATH_NOT_DIRECTORY',
      `Workspace path is not a directory: ${path}`,
    )
  }
}

async function promptWorkspacePath(
  context: CommandContext,
  initial: string,
): Promise<{ path: string; create: boolean } | null> {
  const prompt = context.prompt
  if (prompt === null) {
    return null
  }
  let current = initial
  for (;;) {
    const answer = await prompt.text({
      message: 'Workspace directory',
      ...(current !== '' ? { defaultValue: current } : {}),
      validate: (value: string) =>
        value.trim() === '' ? 'Enter a directory path.' : undefined,
    })
    if (answer === null) {
      return null
    }
    const absolute = resolve(expandHome(answer.trim()))
    current = absolute
    if (existsSync(absolute)) {
      if (statSync(absolute).isDirectory()) {
        return { path: absolute, create: false }
      }
      prompt.log.error(`Path is not a directory: ${absolute}`)
      continue
    }
    const create = await prompt.confirm({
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
    return { path: absolute, create: true }
  }
}

export async function runWorkspacesList(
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
  const rows = Object.entries(loaded.config.workspaces).map(
    ([id, workspace]) => ({
      id,
      path: workspace.path,
      displayName: workspace.displayName,
      aliases: workspace.aliases,
      defaultAgentId: workspace.defaultAgentId ?? null,
      default: loaded.config.defaults.workspaceId === id,
      securityModeOverrides: workspace.securityModeOverrides,
    }),
  )
  const human = [
    'ID\tPATH\tDISPLAY NAME\tALIASES\tDEFAULT AGENT\tDEFAULT',
    ...rows.map(
      (row) =>
        `${row.id}\t${row.path}\t${row.displayName}\t${row.aliases.join(', ')}\t${
          row.defaultAgentId ?? '-'
        }\t${String(row.default)}`,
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

export async function runWorkspacesAdd(
  workspaceId: string | undefined,
  options: WorkspaceCommandOptions = {},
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
    let id = workspaceId ?? options.id
    let path = options.path
    let displayName = options.displayName
    let aliases = options.alias
    let defaultAgentId = options.defaultAgent
    let createDirectory = options.createDirectory === true
    const overrides = options.override

    if (context.prompt !== null) {
      const promptedPath = await promptWorkspacePath(
        context,
        path !== undefined ? resolve(expandHome(path)) : '',
      )
      if (promptedPath === null) {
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
      path = promptedPath.path
      createDirectory = promptedPath.create
      if (id === undefined) {
        const answer = await context.prompt.text({
          message: 'Workspace id',
          defaultValue: slugifyId(basename(path)),
          validate: (value: string) => {
            const normalized = slugifyId(value)
            return normalized in loaded.config.workspaces
              ? 'That workspace id already exists.'
              : undefined
          },
        })
        if (answer === null) {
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
        id = slugifyId(answer)
      }
      const promptedName = await context.prompt.text({
        message: 'Workspace display name',
        defaultValue: displayName ?? (basename(path) || 'Workspace'),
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
      displayName = promptedName
      const promptedAliases = await context.prompt.text({
        message: 'Aliases (comma-separated)',
        defaultValue: aliases?.join(', ') ?? basename(path),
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
      const agents = enabledAgents(loaded.config)
      if (defaultAgentId === undefined && agents.length > 0) {
        const selected = await context.prompt.select({
          message: 'Default agent for this workspace',
          options: [
            ...agents.map(([agentId, name]) => ({
              value: agentId,
              label: `${name} (${agentId})`,
            })),
            { value: '__none__', label: 'No workspace-specific default' },
          ],
          initialValue: '__none__',
        })
        if (selected === null) {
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
        defaultAgentId = selected === '__none__' ? undefined : selected
      }
    }

    if (path === undefined || path.trim() === '') {
      throw new ConfigError(
        'WORKSPACE_PATH_REQUIRED',
        'Pass --path <directory> for non-interactive workspace creation.',
      )
    }
    path = resolve(expandHome(path))
    validateWorkspacePath(path)
    if (!existsSync(path) && !createDirectory) {
      throw new ConfigError(
        'WORKSPACE_PATH_MISSING',
        `Workspace path does not exist: ${path}. Re-run with --create-directory to create an empty directory.`,
      )
    }
    id = slugifyId(id ?? basename(path))
    if (id in loaded.config.workspaces) {
      throw new ConfigError(
        'WORKSPACE_ID_EXISTS',
        `Workspace "${id}" already exists. Use 'aata workspaces configure ${id}'.`,
      )
    }
    validateWorkspaceDefaultAgent(loaded.config, defaultAgentId)
    const securityModeOverrides =
      overrides !== undefined && overrides.length > 0
        ? parseOverrides(overrides, loaded.config)
        : {}

    const workspace: WorkspaceConfig = {
      path,
      displayName: displayName?.trim() || basename(path) || 'Workspace',
      aliases: normalizeAliases(
        aliases !== undefined && aliases.length > 0
          ? aliases
          : [basename(path) || 'workspace'],
      ),
      securityModeOverrides,
      ...(defaultAgentId !== undefined ? { defaultAgentId } : {}),
    }

    const candidate = cloneRecord(loaded.raw)
    const workspaces = record(candidate['workspaces'])
    workspaces[id] = workspace
    candidate['workspaces'] = workspaces
    const defaults = record(candidate['defaults'])
    if (
      typeof defaults['workspaceId'] !== 'string' ||
      defaults['workspaceId'] === ''
    ) {
      defaults['workspaceId'] = id
    }
    candidate['defaults'] = defaults

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
        createDirectories: createDirectory ? [path] : [],
      },
      planLines: [
        `Add workspace "${id}" at ${path}.`,
        ...(createDirectory ? [`Create an empty directory at ${path}.`] : []),
      ],
      humanLines: [`Workspace "${id}" configured.`],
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

export async function runWorkspacesConfigure(
  workspaceId: string,
  options: WorkspaceCommandOptions = {},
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
    const existing = loaded.config.workspaces[workspaceId]
    if (existing === undefined) {
      throw new ConfigError(
        'WORKSPACE_NOT_FOUND',
        `Workspace "${workspaceId}" does not exist.`,
      )
    }
    let path = existing.path
    let displayName = existing.displayName
    let aliases = [...existing.aliases]
    let defaultAgentId = existing.defaultAgentId
    let createDirectory = options.createDirectory === true
    const overrides =
      options.override !== undefined && options.override.length > 0
        ? options.override
        : Object.entries(existing.securityModeOverrides).map(
            ([agentId, mode]) => `${agentId}=${mode}`,
          )

    if (context.prompt !== null) {
      const promptedPath = await promptWorkspacePath(context, path)
      if (promptedPath === null) {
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
      path = promptedPath.path
      createDirectory = promptedPath.create
      const promptedName = await context.prompt.text({
        message: 'Workspace display name',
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
      const agents = enabledAgents(loaded.config)
      const selected = await context.prompt.select({
        message: 'Default agent for this workspace',
        options: [
          ...agents.map(([agentId, name]) => ({
            value: agentId,
            label: `${name} (${agentId})`,
          })),
          { value: '__none__', label: 'No workspace-specific default' },
        ],
        initialValue: defaultAgentId ?? '__none__',
      })
      if (selected === null) {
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
      defaultAgentId = selected === '__none__' ? undefined : selected
    }

    path = options.path !== undefined ? resolve(expandHome(options.path)) : path
    validateWorkspacePath(path)
    if (!existsSync(path) && !createDirectory) {
      throw new ConfigError(
        'WORKSPACE_PATH_MISSING',
        `Workspace path does not exist: ${path}. Re-run with --create-directory to create an empty directory.`,
      )
    }
    displayName = options.displayName?.trim() || displayName
    if (options.alias !== undefined && options.alias.length > 0) {
      aliases = normalizeAliases(options.alias)
    }
    if (options.defaultAgent !== undefined) {
      defaultAgentId =
        options.defaultAgent === '' ? undefined : options.defaultAgent
    }
    validateWorkspaceDefaultAgent(loaded.config, defaultAgentId)
    const securityModeOverrides = parseOverrides(overrides, loaded.config)

    const candidate = cloneRecord(loaded.raw)
    const workspaces = record(candidate['workspaces'])
    workspaces[workspaceId] = {
      path,
      displayName,
      aliases,
      securityModeOverrides,
      ...(defaultAgentId !== undefined ? { defaultAgentId } : {}),
    }
    candidate['workspaces'] = workspaces

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
        createDirectories: createDirectory ? [path] : [],
      },
      planLines: [
        `Configure workspace "${workspaceId}" at ${path}.`,
        ...(createDirectory ? [`Create an empty directory at ${path}.`] : []),
      ],
      humanLines: [`Workspace "${workspaceId}" updated.`],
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

export async function runWorkspacesRemove(
  workspaceId: string,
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
    if (!(workspaceId in loaded.config.workspaces)) {
      throw new ConfigError(
        'WORKSPACE_NOT_FOUND',
        `Workspace "${workspaceId}" does not exist.`,
      )
    }
    if (loaded.config.defaults.workspaceId === workspaceId) {
      throw new ConfigError(
        'WORKSPACE_IS_DEFAULT',
        `Workspace "${workspaceId}" is the default workspace. Select a new default first with 'aata workspaces default <workspaceId>'.`,
      )
    }
    const candidate = cloneRecord(loaded.raw)
    const workspaces = record(candidate['workspaces'])
    delete workspaces[workspaceId]
    candidate['workspaces'] = workspaces
    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [`Remove workspace "${workspaceId}".`],
      humanLines: [`Workspace "${workspaceId}" removed.`],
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

export async function runWorkspacesDefault(
  workspaceId: string,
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
    if (!(workspaceId in loaded.config.workspaces)) {
      throw new ConfigError(
        'WORKSPACE_NOT_FOUND',
        `Workspace "${workspaceId}" does not exist.`,
      )
    }
    const candidate = cloneRecord(loaded.raw)
    const defaults = record(candidate['defaults'])
    defaults['workspaceId'] = workspaceId
    candidate['defaults'] = defaults
    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [`Set default workspace to "${workspaceId}".`],
      humanLines: [`Default workspace set to "${workspaceId}".`],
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
