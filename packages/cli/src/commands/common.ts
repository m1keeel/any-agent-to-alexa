import { resolve } from 'node:path'
import { ConfigError, resolveConfigPath } from '@any-agent-alexa/core'
import type { CliIo, CommandResult } from '../ui/output.js'
export type { CommandResult } from '../ui/output.js'
import {
  defaultCliIo,
  exitCodeForStatus,
  RESTART_REMINDER,
  writeError,
  writeJsonResult,
  writePlan,
} from '../ui/output.js'
import type { PromptAdapter } from '../ui/clack.js'
import { createClackPromptAdapter } from '../ui/clack.js'
import { isInteractive } from '../ui/output.js'
import { ConfigStore } from '../config/store.js'
import {
  makeSetupState,
  resolveSetupStatePath,
  serializeSetupState,
  type SetupStage,
} from '../config/setup-state.js'
import type { EditableState } from '../config/editable-state.js'
import type { JsonRecord } from '../setup/planner.js'
import type { TransactionInput } from '../config/transaction.js'

export interface GlobalCliOptions {
  config?: string
  dryRun?: boolean
  json?: boolean
  yes?: boolean
  accessible?: boolean
}

export interface CliPaths {
  configPath: string
  configDir: string
  setupStatePath: string
  skillPackagePath: string
}

export interface CommandContext {
  options: GlobalCliOptions
  io: CliIo
  paths: CliPaths
  store: ConfigStore
  prompt: PromptAdapter | null
  interactive: boolean
}

export interface CommandOptions extends GlobalCliOptions {
  /** Programmatic/test alias for the global `--config` option. */
  configPath?: string
  io?: CliIo
  prompt?: PromptAdapter | null
  interactive?: boolean
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
  stderr?: NodeJS.WriteStream
}

export function resolveCliPaths(configPath?: string): CliPaths {
  const absolute = resolve(resolveConfigPath(configPath))
  return {
    configPath: absolute,
    configDir: resolve(absolute, '..'),
    setupStatePath: resolveSetupStatePath(absolute),
    skillPackagePath: resolve(resolve(absolute, '..'), 'skill-package'),
  }
}

export function isDefaultConfigPath(configPath: string): boolean {
  return resolve(configPath) === resolve(resolveConfigPath())
}

export function shellQuoteIfNeeded(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function formatAataCommand(args: string, configPath?: string): string {
  if (configPath === undefined || isDefaultConfigPath(configPath)) {
    return `aata ${args}`
  }
  return `aata --config ${shellQuoteIfNeeded(configPath)} ${args}`
}

export function createCommandContext(options: CommandOptions): CommandContext {
  const paths = resolveCliPaths(options.config ?? options.configPath)
  const interactive =
    options.interactive ??
    isInteractive({
      ...(options.yes !== undefined ? { yes: options.yes } : {}),
      ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      ...(options.json !== undefined ? { json: options.json } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
      ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
    })
  let prompt: PromptAdapter | null
  if (options.prompt !== undefined) {
    prompt = options.prompt
  } else if (interactive) {
    prompt = createClackPromptAdapter({
      accessible: options.accessible === true,
      ...(options.stdin !== undefined ? { input: options.stdin } : {}),
      ...(options.stderr !== undefined ? { output: options.stderr } : {}),
    })
  } else {
    prompt = null
  }
  return {
    options,
    io: options.io ?? defaultCliIo,
    paths,
    store: new ConfigStore({ configPath: paths.configPath }),
    prompt,
    interactive,
  }
}

export function hasGlobalFlags(options: CommandOptions): boolean {
  return (
    options.yes === true || options.dryRun === true || options.json === true
  )
}

export function errorResult(
  paths: CliPaths,
  code: string,
  message: string,
  extras: Partial<CommandResult> = {},
): CommandResult {
  return {
    status: 'error',
    actions: [],
    changed: false,
    configPath: paths.configPath,
    error: { code, message },
    ...extras,
  }
}

export function errorFromUnknown(
  paths: CliPaths,
  error: unknown,
): CommandResult {
  if (error instanceof ConfigError) {
    return errorResult(paths, error.code, error.message)
  }
  return errorResult(paths, 'INTERNAL_ERROR', (error as Error).message)
}

export function emitResult(
  io: CliIo,
  result: CommandResult,
  options: {
    json?: boolean
    humanLines?: readonly string[]
    nonInteractive?: boolean
  },
): number {
  const asJson = options.json === true
  if (asJson) {
    writeJsonResult(io, result)
  } else if (result.status === 'error') {
    writeError(io, result)
    if (result.nextSteps !== undefined) {
      writePlan(io, result.nextSteps)
    }
  } else {
    for (const line of options.humanLines ?? []) {
      io.out(line)
    }
    for (const line of result.nextSteps ?? []) {
      io.out(line)
    }
  }
  return exitCodeForStatus(result.status, {
    nonInteractive: options.nonInteractive ?? true,
  })
}

export function emitPlan(
  io: CliIo,
  lines: readonly string[],
  options: { json?: boolean },
): void {
  if (options.json !== true) {
    writePlan(io, lines)
  }
}

export function restartNextSteps(
  extra: readonly string[] = [],
  configPath?: string,
): string[] {
  return [
    ...extra,
    `Restart '${formatAataCommand('start', configPath)}' for the changes to take effect.`,
  ]
}

export async function confirmPlan(
  prompt: PromptAdapter,
  lines: readonly string[],
  question = 'Apply these changes?',
): Promise<boolean | null> {
  prompt.note(lines.join('\n'), 'Plan')
  return await prompt.confirm({ message: question, initialValue: false })
}

export interface EditableMutationRunOptions {
  ctx: CommandContext
  target: EditableState
  candidateRaw: JsonRecord
  identity?: {
    applicationId?: string
    allowedUserIds?: readonly string[]
  }
  regenerateSkillPackage?: boolean
  forceSkillPackage?: boolean
  planLines: readonly string[]
  humanLines?: readonly string[]
  nextSteps?: readonly string[]
  setupNextSteps?: readonly string[]
  requireConfirmation?: boolean
  successStatus?: 'updated' | 'ready'
  skillPackagePath?: string
  createDirectories?: readonly string[]
  data?: unknown
}

const SETUP_DRAFT_UPDATED_NOTE =
  'Updated the resumable setup draft (setup.json).'

function setupNextStepsFor(
  options: EditableMutationRunOptions,
): string[] | undefined {
  if (options.setupNextSteps !== undefined) {
    return [...new Set([...options.setupNextSteps, SETUP_DRAFT_UPDATED_NOTE])]
  }
  if (options.nextSteps === undefined) {
    return [SETUP_DRAFT_UPDATED_NOTE]
  }
  const cleaned = options.nextSteps
    .map((line) => {
      if (/^\s*Restart '.*' for the changes to take effect\.\s*$/.test(line)) {
        return ''
      }
      return line
        .replace(/ Restart .* for the changes to take effect\.$/, '')
        .trim()
    })
    .filter((line) => line !== '' && line !== RESTART_REMINDER)
  return [...new Set([...cleaned, SETUP_DRAFT_UPDATED_NOTE])]
}

function nextSetupStage(
  target: Extract<EditableState, { mode: 'setup' }>,
  applicationId: string | undefined,
): SetupStage {
  if (target.state.stage === 'pairing') {
    return 'pairing'
  }
  return applicationId !== undefined ? 'console_ready' : 'local_ready'
}

function sameStringArray(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

export async function runEditableMutation(
  options: EditableMutationRunOptions,
): Promise<number> {
  const { ctx, target } = options
  const [
    { applyTransaction, buildTransactionPlan },
    { packageMatches, projectPackage, rawSettings },
    { validateLocalDraft },
    { stripSetupIdentity, validateSetupDraft },
  ] = await Promise.all([
    import('../config/transaction.js'),
    import('../setup/planner.js'),
    import('../setup/draft.js'),
    import('../config/editable-state.js'),
  ])
  let transactionInput: TransactionInput
  let nextSteps: string[] | undefined
  try {
    if (target.mode === 'config') {
      ctx.store.validate(options.candidateRaw)
      const configText = ctx.store.serialize(options.candidateRaw)
      const configChanged = configText !== ctx.store.serialize(target.raw)
      let packageFiles: Map<string, string> | undefined
      if (options.regenerateSkillPackage === true) {
        const files = projectPackage(rawSettings(options.candidateRaw))
        if (
          !packageMatches(files, ctx.paths.skillPackagePath) ||
          options.forceSkillPackage === true
        ) {
          packageFiles = files
        }
      }
      transactionInput = {
        configPath: ctx.paths.configPath,
        ...(configChanged
          ? {
              configText,
              configBeforeSha256: target.sha256,
            }
          : {}),
        ...(packageFiles !== undefined
          ? {
              skillPackagePath: ctx.paths.skillPackagePath,
              skillPackageFiles: packageFiles,
            }
          : {}),
        ...(options.createDirectories !== undefined &&
        options.createDirectories.length > 0
          ? { createDirectories: [...options.createDirectories] }
          : {}),
      }
      nextSteps =
        options.nextSteps !== undefined ? [...options.nextSteps] : undefined
    } else {
      const draft = stripSetupIdentity(options.candidateRaw)
      const applicationId =
        options.identity?.applicationId !== undefined
          ? options.identity.applicationId.trim() !== ''
            ? options.identity.applicationId.trim()
            : undefined
          : target.applicationId
      const allowedUserIds = [
        ...new Set(
          (options.identity?.allowedUserIds ?? target.allowedUserIds)
            .map((userId) => userId.trim())
            .filter(Boolean),
        ),
      ]
      validateSetupDraft(ctx.store, draft, applicationId, allowedUserIds)
      validateLocalDraft(draft)
      const stage = nextSetupStage(target, applicationId)
      const draftChanged = JSON.stringify(draft) !== JSON.stringify(target.raw)
      const identityChanged =
        applicationId !== target.applicationId ||
        !sameStringArray(allowedUserIds, target.allowedUserIds)
      const stageChanged = stage !== target.state.stage
      const stateChanged = draftChanged || identityChanged || stageChanged
      const state = makeSetupState({
        stage,
        draft,
        ...(applicationId !== undefined ? { applicationId } : {}),
        allowedUserIds,
        createdAt: target.state.createdAt,
      })
      const setupText = serializeSetupState(state)
      let packageFiles: Map<string, string> | undefined
      if (options.regenerateSkillPackage === true) {
        const files = projectPackage(rawSettings(draft))
        if (
          !packageMatches(files, ctx.paths.skillPackagePath) ||
          options.forceSkillPackage === true
        ) {
          packageFiles = files
        }
      }
      transactionInput = {
        configPath: ctx.paths.configPath,
        ...(stateChanged
          ? {
              setupStatePath: ctx.paths.setupStatePath,
              setupStateText: setupText,
            }
          : {}),
        ...(packageFiles !== undefined
          ? {
              skillPackagePath: ctx.paths.skillPackagePath,
              skillPackageFiles: packageFiles,
            }
          : {}),
        ...(options.createDirectories !== undefined &&
        options.createDirectories.length > 0
          ? { createDirectories: [...options.createDirectories] }
          : {}),
      }
      nextSteps = setupNextStepsFor(options)
    }
  } catch (error) {
    return emitResult(ctx.io, errorFromUnknown(ctx.paths, error), {
      json: ctx.options.json === true,
      nonInteractive: !ctx.interactive,
    })
  }

  const plan = buildTransactionPlan(transactionInput)
  const planLines = [
    ...options.planLines,
    ...plan.actions.map((action) => actionLabel(action.kind, action.path)),
  ]
  const needsConfirmation =
    options.requireConfirmation === true && ctx.options.yes !== true
  const willPrompt =
    needsConfirmation &&
    ctx.options.dryRun !== true &&
    ctx.interactive &&
    ctx.prompt !== null
  if (!willPrompt) {
    emitPlan(ctx.io, planLines, { json: ctx.options.json === true })
  }

  if (ctx.options.dryRun === true) {
    return emitResult(
      ctx.io,
      {
        status: 'planned',
        actions: plan.actions,
        changed: false,
        configPath: ctx.paths.configPath,
        ...(options.skillPackagePath !== undefined
          ? { skillPackagePath: options.skillPackagePath }
          : {}),
        ...(options.data !== undefined ? { data: options.data } : {}),
      },
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
    )
  }

  if (needsConfirmation) {
    if (!ctx.interactive || ctx.prompt === null) {
      return emitResult(
        ctx.io,
        {
          status: 'needs_confirmation',
          actions: plan.actions,
          // Established CLI contract: needs_confirmation previews whether
          // applying the plan would change state; only --dry-run promises false.
          changed: plan.actions.length > 0,
          configPath: ctx.paths.configPath,
          ...(options.skillPackagePath !== undefined
            ? { skillPackagePath: options.skillPackagePath }
            : {}),
          nextSteps: ['Re-run with --yes to apply this plan.'],
        },
        { json: ctx.options.json === true, nonInteractive: true },
      )
    }
    const approved = await confirmPlan(ctx.prompt, planLines)
    if (approved === null || approved === false) {
      return emitResult(
        ctx.io,
        {
          status: 'cancelled',
          actions: plan.actions,
          changed: false,
          configPath: ctx.paths.configPath,
          ...(options.skillPackagePath !== undefined
            ? { skillPackagePath: options.skillPackagePath }
            : {}),
        },
        {
          json: ctx.options.json === true,
          humanLines: ['Cancelled. No changes were made.'],
        },
      )
    }
  }

  try {
    const applied = applyTransaction(plan)
    return emitResult(
      ctx.io,
      {
        status: options.successStatus ?? 'updated',
        actions: applied.actions,
        changed: applied.changed,
        configPath: ctx.paths.configPath,
        ...(options.skillPackagePath !== undefined
          ? { skillPackagePath: options.skillPackagePath }
          : {}),
        ...(applied.backupPaths.length > 0
          ? { backupPaths: applied.backupPaths }
          : {}),
        ...(nextSteps !== undefined ? { nextSteps } : {}),
        ...(options.data !== undefined ? { data: options.data } : {}),
      },
      {
        json: ctx.options.json === true,
        humanLines: options.humanLines ?? [],
        nonInteractive: !ctx.interactive,
      },
    )
  } catch (error) {
    return emitResult(ctx.io, errorFromUnknown(ctx.paths, error), {
      json: ctx.options.json === true,
      nonInteractive: !ctx.interactive,
    })
  }
}

function actionLabel(kind: string, path: string): string {
  switch (kind) {
    case 'create_directory':
      return `- Create directory: ${path}`
    case 'write_config':
      return `- Write config: ${path}`
    case 'write_skill_package':
      return `- Write skill package: ${path}`
    case 'write_setup_state':
      return `- Write setup state: ${path}`
    case 'delete_setup_state':
      return `- Remove setup state: ${path}`
    default:
      return `- ${kind}: ${path}`
  }
}

export const CLI_IO = defaultCliIo
