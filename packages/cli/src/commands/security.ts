import {
  ConfigError,
  PIN_FORMAT_REGEX,
  SecurityModeSchema,
  hashPin,
  resolveEffectiveSecurityMode,
  type BridgeConfig,
  type SecurityMode,
} from '@any-agent-alexa/core'
import {
  loadEditableState,
  isEditableState,
  type EditableState,
} from '../config/editable-state.js'
import { cloneRecord, type JsonRecord } from '../setup/planner.js'
import { promptPinTwice } from '../setup/prompts.js'
import { formatTable } from '../ui/output.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  restartNextSteps,
  runEditableMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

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

function ensureLoaded(ctx: CommandContext): EditableState | CommandResult {
  return loadEditableState(ctx)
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
  if (!isEditableState(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  const rows = securityRows(loaded.config)
  const human = formatTable(
    ['AGENT', 'WORKSPACE', 'MODE', 'SOURCE'],
    rows.map((row) => [
      row.agentId,
      row.workspaceId ?? '(agent)',
      row.mode,
      row.source,
    ]),
  )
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
  if (!isEditableState(loaded)) {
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

    return await runEditableMutation({
      ctx: context,
      target: loaded,
      candidateRaw: candidate,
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
      nextSteps: restartNextSteps([], context.paths.configPath),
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
  if (!isEditableState(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const targetFile = loaded.mode === 'config' ? 'config.json' : 'setup.json'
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
      return await runEditableMutation({
        ctx: context,
        target: loaded,
        candidateRaw: candidate,
        planLines: [`Remove pinHash and pinSalt from ${targetFile}.`],
        humanLines: ['Verbal PIN cleared.'],
        nextSteps: restartNextSteps(
          [
            'confirm-write agents will fail closed until a new PIN is configured.',
          ],
          context.paths.configPath,
        ),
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
    return await runEditableMutation({
      ctx: context,
      target: loaded,
      candidateRaw: candidate,
      planLines: [
        `Store only the salted scrypt PIN hash and salt in ${targetFile}.`,
      ],
      humanLines: ['Verbal PIN saved.'],
      nextSteps: restartNextSteps([], context.paths.configPath),
      requireConfirmation: false,
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

function editableAllowedUserIds(state: EditableState): string[] {
  return state.mode === 'config'
    ? [...state.config.alexa.allowedUserIds]
    : [...state.allowedUserIds]
}

export async function runSecurityUsersList(
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isEditableState(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  const allowedUserIds = editableAllowedUserIds(loaded)
  const human =
    allowedUserIds.length === 0
      ? ['No allowed Alexa users configured.']
      : ['ALLOWED ALEXA USER IDS', ...allowedUserIds.map((id) => `- ${id}`)]
  return emitResult(
    context.io,
    {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      data: { mode: loaded.mode, allowedUserIds },
    },
    {
      json: context.options.json === true,
      humanLines: human,
      nonInteractive: !context.interactive,
    },
  )
}

export async function runSecurityUsersAdd(
  userId: string,
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isEditableState(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const trimmed = userId.trim()
    if (trimmed === '') {
      throw new ConfigError(
        'SECURITY_USER_ID_INVALID',
        'Provide a non-empty Alexa user ID.',
      )
    }
    const current = editableAllowedUserIds(loaded)
    if (current.includes(trimmed)) {
      return emitResult(
        context.io,
        {
          status: 'ready',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          data: { mode: loaded.mode, allowedUserIds: current },
        },
        {
          json: context.options.json === true,
          humanLines: [
            `Alexa user ${trimmed} is already allowed. No changes were made.`,
          ],
          nonInteractive: !context.interactive,
        },
      )
    }
    const next = [...current, trimmed]
    if (loaded.mode === 'config') {
      const candidate = cloneRecord(loaded.raw)
      const alexa = record(candidate['alexa'])
      alexa['allowedUserIds'] = next
      candidate['alexa'] = alexa
      return await runEditableMutation({
        ctx: context,
        target: loaded,
        candidateRaw: candidate,
        planLines: [`Add allowed Alexa user ${trimmed}.`],
        humanLines: [`Allowed Alexa user ${trimmed} added.`],
        nextSteps: restartNextSteps([], context.paths.configPath),
        requireConfirmation: true,
        data: { mode: loaded.mode, allowedUserIds: next },
      })
    }
    return await runEditableMutation({
      ctx: context,
      target: loaded,
      candidateRaw: cloneRecord(loaded.raw),
      identity: { allowedUserIds: next },
      planLines: [`Add allowed Alexa user ${trimmed} to the setup draft.`],
      humanLines: [`Allowed Alexa user ${trimmed} added to setup.json.`],
      nextSteps: restartNextSteps([], context.paths.configPath),
      requireConfirmation: true,
      data: { mode: loaded.mode, allowedUserIds: next },
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runSecurityUsersRemove(
  userId: string,
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const loaded = ensureLoaded(context)
  if (!isEditableState(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const trimmed = userId.trim()
    if (trimmed === '') {
      throw new ConfigError(
        'SECURITY_USER_ID_INVALID',
        'Provide a non-empty Alexa user ID.',
      )
    }
    const current = editableAllowedUserIds(loaded)
    if (!current.includes(trimmed)) {
      throw new ConfigError(
        'SECURITY_USER_NOT_FOUND',
        `Allowed Alexa user "${trimmed}" was not found.`,
      )
    }
    const next = current.filter((id) => id !== trimmed)
    if (loaded.mode === 'config' && next.length === 0) {
      throw new ConfigError(
        'SECURITY_LAST_USER_REQUIRED',
        'Cannot remove the last allowed Alexa user from config.json (fail-closed). Add another user first.',
      )
    }
    if (loaded.mode === 'config') {
      const candidate = cloneRecord(loaded.raw)
      const alexa = record(candidate['alexa'])
      alexa['allowedUserIds'] = next
      candidate['alexa'] = alexa
      return await runEditableMutation({
        ctx: context,
        target: loaded,
        candidateRaw: candidate,
        planLines: [`Remove allowed Alexa user ${trimmed}.`],
        humanLines: [`Allowed Alexa user ${trimmed} removed.`],
        nextSteps: restartNextSteps([], context.paths.configPath),
        requireConfirmation: true,
        data: { mode: loaded.mode, allowedUserIds: next },
      })
    }
    return await runEditableMutation({
      ctx: context,
      target: loaded,
      candidateRaw: cloneRecord(loaded.raw),
      identity: { allowedUserIds: next },
      planLines: [`Remove allowed Alexa user ${trimmed} from the setup draft.`],
      humanLines: [`Allowed Alexa user ${trimmed} removed from setup.json.`],
      nextSteps: restartNextSteps([], context.paths.configPath),
      requireConfirmation: true,
      data: { mode: loaded.mode, allowedUserIds: next },
    })
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}
