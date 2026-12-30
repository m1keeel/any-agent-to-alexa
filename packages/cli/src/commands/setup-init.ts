import { existsSync, lstatSync } from 'node:fs'
import { ConfigError } from '@any-agent-alexa/core'
import {
  buildTransactionPlan,
  applyTransaction,
  describeAction,
} from '../config/transaction.js'
import { makeSetupState, serializeSetupState } from '../config/setup-state.js'
import { validateSetupDraft } from '../config/editable-state.js'
import {
  baseDraft,
  packageMatches,
  projectPackage,
  rawSettings,
  type JsonRecord,
} from '../setup/planner.js'
import {
  applyAgentFlags,
  applyEndpointFlag,
  applyInvocationFlags,
  applyLocaleFlags,
  applyPin,
  applySslCertFlag,
  applyWorkspaceFlags,
  configureEnabledAgents,
  ensureDefaultAgent,
  parseSecurityMode,
  validateLocalDraft,
  validateWorkspacePaths,
} from '../setup/draft.js'
import {
  confirmPlan,
  createCommandContext,
  emitPlan,
  emitResult,
  errorFromUnknown,
  formatAataCommand,
  type CommandOptions,
} from './common.js'

export interface SetupInitOptions extends CommandOptions {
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
  invocation?: string[]
  createDirectory?: boolean
  force?: boolean
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export async function runSetupInit(
  options: SetupInitOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    if (pathExists(context.paths.configPath)) {
      throw new ConfigError(
        'CONFIG_ALREADY_EXISTS',
        `Refusing to overwrite the existing config at ${context.paths.configPath}. Edit it with typed commands instead.`,
      )
    }
    const agents = options.agent ?? []
    const locales = options.locale ?? []
    if (
      agents.length === 0 ||
      (locales.length === 0 && options.defaultLocale === undefined)
    ) {
      throw new ConfigError(
        'SETUP_SCOPE_REQUIRED',
        'Pass at least one --agent and at least one --locale (or --default-locale).',
      )
    }
    if (pathExists(context.paths.setupStatePath) && options.force !== true) {
      throw new ConfigError(
        'SETUP_STATE_EXISTS',
        `A setup draft already exists at ${context.paths.setupStatePath}. Pass --force to reset it, or edit it with typed commands / 'aata setup --resume'.`,
      )
    }

    const draft = baseDraft(context.paths.configPath)
    const directoriesToCreate: string[] = []
    applyAgentFlags(draft, agents)
    const localeFlags =
      locales.length > 0 ? locales : [options.defaultLocale as string]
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
    }
    if (options.pin !== undefined) {
      applyPin(draft, options.pin)
    }
    applyInvocationFlags(draft, options.invocation)
    const endpointNotice = applyEndpointFlag(draft, options.endpointUrl)
    applySslCertFlag(draft, options.sslCert)

    ensureDefaultAgent(draft)
    validateLocalDraft(draft)
    validateWorkspacePaths(draft, directoriesToCreate)
    validateSetupDraft(context.store, draft, undefined, [])

    const state = makeSetupState({
      stage: 'local_ready',
      draft,
      allowedUserIds: [],
    })
    const setupStateText = serializeSetupState(state)
    const packageFiles = projectPackage(rawSettings(draft))
    const packageChanged = !packageMatches(
      packageFiles,
      context.paths.skillPackagePath,
    )
    const createDirectories = [
      ...(existsSync(context.paths.configDir) ? [] : [context.paths.configDir]),
      ...directoriesToCreate,
    ]
    const plan = buildTransactionPlan({
      configPath: context.paths.configPath,
      ...(packageChanged
        ? {
            skillPackagePath: context.paths.skillPackagePath,
            skillPackageFiles: packageFiles,
          }
        : {}),
      setupStatePath: context.paths.setupStatePath,
      setupStateText,
      ...(createDirectories.length > 0 ? { createDirectories } : {}),
    })
    const planLines = [
      `Initialize setup draft at ${context.paths.setupStatePath}.`,
      'Local skill package will be generated from the selected locales and invocation names.',
      ...(endpointNotice !== undefined ? [endpointNotice] : []),
      ...plan.actions.map((action) => `- ${describeAction(action)}`),
    ]
    const needsConfirmation = context.options.yes !== true
    const willPrompt =
      needsConfirmation &&
      context.options.dryRun !== true &&
      context.interactive &&
      context.prompt !== null
    if (!willPrompt) {
      emitPlan(context.io, planLines, { json: context.options.json === true })
    }
    if (context.options.dryRun === true) {
      return emitResult(
        context.io,
        {
          status: 'planned',
          actions: plan.actions,
          changed: false,
          configPath: context.paths.configPath,
          skillPackagePath: context.paths.skillPackagePath,
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }
    if (needsConfirmation) {
      if (!context.interactive || context.prompt === null) {
        return emitResult(
          context.io,
          {
            status: 'needs_confirmation',
            actions: plan.actions,
            changed: plan.actions.length > 0,
            configPath: context.paths.configPath,
            skillPackagePath: context.paths.skillPackagePath,
            nextSteps: ['Re-run with --yes to apply this setup draft plan.'],
          },
          { json: context.options.json === true, nonInteractive: true },
        )
      }
      const approved = await confirmPlan(context.prompt, planLines)
      if (approved === null || approved === false) {
        return emitResult(
          context.io,
          {
            status: 'cancelled',
            actions: plan.actions,
            changed: false,
            configPath: context.paths.configPath,
            skillPackagePath: context.paths.skillPackagePath,
          },
          {
            json: context.options.json === true,
            humanLines: ['Cancelled. No changes were made.'],
          },
        )
      }
    }

    const applied = applyTransaction(plan)
    const alexa = record(draft['alexa'])
    const enabledLocales = Array.isArray(alexa['enabledLocales'])
      ? (alexa['enabledLocales'] as string[])
      : []
    const enabledAgents = Object.entries(record(draft['agents']))
      .filter(([, agent]) => record(agent)['enabled'] !== false)
      .map(([id]) => id)
    const port = Number(record(draft['server'])['port'] ?? 3456)
    return emitResult(
      context.io,
      {
        status: 'ready',
        actions: applied.actions,
        changed: applied.changed,
        configPath: context.paths.configPath,
        skillPackagePath: context.paths.skillPackagePath,
        ...(applied.backupPaths.length > 0
          ? { backupPaths: applied.backupPaths }
          : {}),
        data: {
          stage: 'local_ready',
          enabledLocales,
          agents: enabledAgents,
          skillPackagePath: context.paths.skillPackagePath,
        },
        nextSteps: [
          `Setup draft written to ${context.paths.setupStatePath}.`,
          'Customize it with typed commands: aata agents, aata workspaces, aata locales, aata invocation, aata security.',
          `Configure the Alexa skill with "${formatAataCommand('skill deploy', context.paths.configPath)}" or "${formatAataCommand('skill configure --endpoint-url <url> --ssl-cert <type>', context.paths.configPath)}".`,
          `Expose port ${String(port)} and run "${formatAataCommand('setup pair --timeout 180 --json', context.paths.configPath)}", then finalize with "${formatAataCommand('setup --resume --user-id <id> --yes --json', context.paths.configPath)}".`,
        ],
      },
      {
        json: context.options.json === true,
        humanLines: [
          'Setup draft initialized.',
          ...(endpointNotice !== undefined ? [endpointNotice] : []),
        ],
        nonInteractive: !context.interactive,
      },
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}
