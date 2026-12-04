import {
  ConfigError,
  PIN_FORMAT_REGEX,
  SecurityModeSchema,
  hashPin,
  resolveEffectiveSecurityMode,
  type BridgeConfig,
  type SecurityMode,
} from '@any-agent-alexa/core'
import { cloneRecord, type JsonRecord } from '../setup/planner.js'
import { promptPinTwice } from '../setup/prompts.js'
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

export interface SecurityCommandOptions extends CommandOptions {
  agent?: string
  workspace?: string
  mode?: string
  pin?: string
  clear?: boolean
}

type ModeSource = 'workspace override' | 'agent' | 'global default'

interface SecurityRow {
  agentId: string
  workspaceId: string | null
  mode: SecurityMode
  source: ModeSource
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

function sourceFor(
  config: BridgeConfig,
  agentId: string,
  workspaceId: string | null,
): ModeSource {
  if (
    workspaceId !== null &&
    config.workspaces[workspaceId]?.securityModeOverrides[agentId] !== undefined
  ) {
    return 'workspace override'
  }
  if (config.agents[agentId]?.securityMode !== undefined) {
    return 'agent'
  }
  return 'global default'
}

function securityRows(config: BridgeConfig): SecurityRow[] {
  const rows: SecurityRow[] = []
  for (const agentId of Object.keys(config.agents)) {
    const workspaceIds: Array<string | null> = [
      null,
      ...Object.keys(config.workspaces),
    ]
    for (const workspaceId of workspaceIds) {
      rows.push({
        agentId,
        workspaceId,
        mode: resolveEffectiveSecurityMode(config, agentId, workspaceId),
        source: sourceFor(config, agentId, workspaceId),
      })
    }
  }
  return rows
}

function parseMode(value: string): SecurityMode {
  const result = SecurityModeSchema.safeParse(value)
  if (!result.success) {
    throw new ConfigError(
      'SECURITY_MODE_INVALID',
      `Invalid security mode "${value}". Expected read-only, confirm-write or auto.`,
    )
  }
  return result.data
}

function hasPin(config: BridgeConfig): boolean {
  return Boolean(config.security.pinHash && config.security.pinSalt)
}

function setPin(candidate: JsonRecord, pin: string): void {
  if (!PIN_FORMAT_REGEX.test(pin)) {
    throw new ConfigError('PIN_INVALID_FORMAT', 'PIN must be exactly 4 digits.')
  }
  const hashed = hashPin(pin)
  candidate['security'] = {
    ...(candidate['security'] !== null &&
    typeof candidate['security'] === 'object' &&
    !Array.isArray(candidate['security'])
      ? (candidate['security'] as JsonRecord)
      : {}),
    ...hashed,
  }
}

function clearPin(candidate: JsonRecord): void {
  if (
    candidate['security'] !== null &&
    typeof candidate['security'] === 'object' &&
    !Array.isArray(candidate['security'])
  ) {
    const security = candidate['security'] as JsonRecord
    delete security['pinHash']
    delete security['pinSalt']
    candidate['security'] = security
  }
}

export async function runSecurityShow(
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
  const rows = securityRows(loaded.config)
  const human = [
    'AGENT\tWORKSPACE\tMODE\tSOURCE',
    ...rows.map(
      (row) =>
        `${row.agentId}\t${row.workspaceId ?? '(agent)'}\t${row.mode}\t${row.source}`,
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

export async function runSecurityMode(
  options: SecurityCommandOptions = {},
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
    if (options.agent === undefined || options.agent.trim() === '') {
      throw new ConfigError(
        'SECURITY_AGENT_REQUIRED',
        'Pass --agent <agentId>.',
      )
    }
    if (options.mode === undefined || options.mode.trim() === '') {
      throw new ConfigError(
        'SECURITY_MODE_REQUIRED',
        'Pass --mode <read-only|confirm-write|auto>.',
      )
    }
    const agentId = options.agent.trim()
    if (!(agentId in loaded.config.agents)) {
      throw new ConfigError(
        'SECURITY_AGENT_UNKNOWN',
        `Agent "${agentId}" does not exist.`,
      )
    }
    let workspaceId: string | undefined
    if (options.workspace !== undefined && options.workspace.trim() !== '') {
      workspaceId = options.workspace.trim()
      if (!(workspaceId in loaded.config.workspaces)) {
        throw new ConfigError(
          'SECURITY_WORKSPACE_UNKNOWN',
          `Workspace "${workspaceId}" does not exist.`,
        )
      }
    }
    const mode = parseMode(options.mode)

    if (mode === 'auto' && context.interactive && context.prompt !== null) {
      const confirmed = await context.prompt.confirm({
        message:
          'Auto mode allows writes without a PIN. This is the least restrictive mode. Continue?',
        initialValue: false,
      })
      if (confirmed !== true) {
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
    } else if (
      mode === 'auto' &&
      context.options.yes !== true &&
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

    let pin = options.pin?.trim()
    if (
      mode === 'confirm-write' &&
      !hasPin(loaded.config) &&
      pin === undefined
    ) {
      if (context.interactive && context.prompt !== null) {
        const entered = await promptPinTwice(context.prompt)
        if (entered === null) {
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
        pin = entered
      } else {
        throw new ConfigError(
          'SECURITY_PIN_REQUIRED',
          "confirm-write requires a configured PIN. Run 'aata security pin' or pass --pin <digits>.",
        )
      }
    }
    if (pin !== undefined && !PIN_FORMAT_REGEX.test(pin)) {
      throw new ConfigError(
        'PIN_INVALID_FORMAT',
        'PIN must be exactly 4 digits.',
      )
    }

    const candidate = cloneRecord(loaded.raw)
    if (workspaceId !== undefined) {
      const workspaces = candidate['workspaces'] as JsonRecord
      const workspace = workspaces[workspaceId] as JsonRecord
      const overrides =
        workspace['securityModeOverrides'] !== null &&
        typeof workspace['securityModeOverrides'] === 'object' &&
        !Array.isArray(workspace['securityModeOverrides'])
          ? (workspace['securityModeOverrides'] as JsonRecord)
          : {}
      overrides[agentId] = mode
      workspace['securityModeOverrides'] = overrides
      workspaces[workspaceId] = workspace
      candidate['workspaces'] = workspaces
    } else {
      const agents = candidate['agents'] as JsonRecord
      const agent = agents[agentId] as JsonRecord
      agent['securityMode'] = mode
      agents[agentId] = agent
      candidate['agents'] = agents
    }
    if (pin !== undefined) {
      setPin(candidate, pin)
    }

    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [
        `Set ${mode} for agent "${agentId}"${
          workspaceId !== undefined ? ` in workspace "${workspaceId}"` : ''
        }.`,
        ...(pin !== undefined
          ? ['Configure a new 4-digit verbal PIN hash.']
          : []),
      ],
      humanLines: [
        `Security mode set to ${mode} for ${agentId}${
          workspaceId !== undefined ? ` in ${workspaceId}` : ''
        }.`,
      ],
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

export async function runSecurityPin(
  options: SecurityCommandOptions = {},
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
    if (options.clear === true) {
      if (context.options.yes !== true && context.options.dryRun !== true) {
        if (context.interactive && context.prompt !== null) {
          const confirmed = await context.prompt.confirm({
            message: 'Clear the configured verbal PIN?',
            initialValue: false,
          })
          if (confirmed !== true) {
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
        } else {
          return emitResult(
            context.io,
            {
              status: 'needs_confirmation',
              actions: [],
              changed: false,
              configPath: context.paths.configPath,
              nextSteps: ['Re-run with --clear --yes to remove the PIN.'],
            },
            { json: context.options.json === true, nonInteractive: true },
          )
        }
      }
      const candidate = cloneRecord(loaded.raw)
      clearPin(candidate)
      return await runMutation({
        ctx: context,
        candidateRaw: candidate,
        transaction: {
          configPath: context.paths.configPath,
          configText: context.store.serialize(candidate),
          configBeforeSha256: loaded.sha256,
        },
        planLines: ['Remove pinHash and pinSalt from config.json.'],
        humanLines: ['Verbal PIN cleared.'],
        nextSteps: restartNextSteps([
          'confirm-write agents will fail closed until a new PIN is configured.',
        ]),
        requireConfirmation: false,
      })
    }

    let pin = options.pin?.trim()
    if (pin === undefined) {
      if (context.interactive && context.prompt !== null) {
        const entered = await promptPinTwice(context.prompt)
        if (entered === null) {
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
        pin = entered
      } else {
        throw new ConfigError(
          'SECURITY_PIN_REQUIRED',
          'No PIN provided. Pass --pin <digits> or run this command interactively.',
        )
      }
    }
    if (!PIN_FORMAT_REGEX.test(pin)) {
      throw new ConfigError(
        'PIN_INVALID_FORMAT',
        'PIN must be exactly 4 digits.',
      )
    }
    const candidate = cloneRecord(loaded.raw)
    setPin(candidate, pin)
    return await runMutation({
      ctx: context,
      candidateRaw: candidate,
      transaction: {
        configPath: context.paths.configPath,
        configText: context.store.serialize(candidate),
        configBeforeSha256: loaded.sha256,
      },
      planLines: [
        'Store only the salted scrypt PIN hash and salt in config.json.',
      ],
      humanLines: ['Verbal PIN saved.'],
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
