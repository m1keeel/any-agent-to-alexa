import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { ConfigError, parseConfig } from '@any-agent-alexa/core'
import { validateInteractionModel } from '@any-agent-alexa/alexa-skill'
import { SetupStateSchema } from './setup-state.js'
import { assertNotSymlink, sha256Text } from './store.js'

export type ConfigAction =
  | { kind: 'create_directory'; path: string }
  | {
      kind: 'write_config'
      path: string
      beforeSha256?: string
      afterSha256: string
    }
  | { kind: 'write_skill_package'; path: string }
  | { kind: 'write_setup_state'; path: string }
  | { kind: 'delete_setup_state'; path: string }

export interface TransactionInput {
  configPath: string
  configText?: string
  configBeforeSha256?: string
  skillPackagePath?: string
  skillPackageFiles?: ReadonlyMap<string, string>
  setupStatePath?: string
  /** `null` deletes the setup state; `undefined` leaves it untouched. */
  setupStateText?: string | null
  createDirectories?: string[]
}

export interface TransactionPlan {
  input: TransactionInput
  actions: ConfigAction[]
}

export interface TransactionApplyOptions {
  dryRun?: boolean
}

export interface TransactionResult {
  changed: boolean
  actions: ConfigAction[]
  backupPaths: string[]
  skillPackagePath?: string
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => resolve(path)))]
}

export function buildTransactionPlan(input: TransactionInput): TransactionPlan {
  const actions: ConfigAction[] = []
  for (const path of uniquePaths(input.createDirectories ?? [])) {
    actions.push({ kind: 'create_directory', path })
  }
  const configPath = resolve(input.configPath)
  if (input.configText !== undefined) {
    actions.push({
      kind: 'write_config',
      path: configPath,
      ...(input.configBeforeSha256 !== undefined
        ? { beforeSha256: input.configBeforeSha256 }
        : {}),
      afterSha256: sha256Text(input.configText),
    })
  }
  const skillPackagePath =
    input.skillPackagePath !== undefined
      ? resolve(input.skillPackagePath)
      : undefined
  if (skillPackagePath !== undefined && input.skillPackageFiles !== undefined) {
    actions.push({ kind: 'write_skill_package', path: skillPackagePath })
  }
  if (
    input.setupStateText !== undefined &&
    input.setupStatePath !== undefined
  ) {
    const path = resolve(input.setupStatePath)
    actions.push(
      input.setupStateText === null
        ? { kind: 'delete_setup_state', path }
        : { kind: 'write_setup_state', path },
    )
  }
  return { input, actions }
}

function backupPathFor(path: string): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '')
  const candidate = `${path}.backup-${stamp}`
  if (!existsSync(candidate)) {
    return candidate
  }
  let index = 1
  while (existsSync(`${candidate}-${index}`)) {
    index += 1
  }
  return `${candidate}-${index}`
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
}

function writeFileAtomic(path: string, contents: string, mode: number): void {
  ensureParent(path)
  const temp = `${path}.tmp-${String(process.pid)}-${Date.now().toString(36)}`
  let fd: number | undefined
  try {
    fd = openSync(temp, 'w', mode)
    writeSync(fd, contents)
    try {
      fsyncSync(fd)
    } catch {
      // fsync is not available on every platform/filesystem.
    }
    closeSync(fd)
    fd = undefined
    chmodSync(temp, mode)
    renameSync(temp, path)
    chmodSync(path, mode)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best effort.
      }
    }
    try {
      if (existsSync(temp)) {
        unlinkSync(temp)
      }
    } catch {
      // Best effort.
    }
    throw error
  }
}

function copyBackup(path: string): string {
  const backup = backupPathFor(path)
  copyFileSync(path, backup)
  chmodSync(backup, 0o600)
  return backup
}

function writeSkillPackageTo(
  directory: string,
  files: ReadonlyMap<string, string>,
): void {
  mkdirSync(directory, { recursive: true })
  for (const [relative, contents] of files) {
    const target = join(directory, ...relative.split('/'))
    ensureParent(target)
    writeFileSync(target, contents, { mode: 0o644 })
  }
}

function validateConfigFile(path: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ConfigError(
      'POST_WRITE_CONFIG_INVALID',
      `Written config at ${path} is not valid JSON: ${(error as Error).message}`,
    )
  }
  parseConfig(parsed)
}

function validateSkillPackageDirectory(directory: string): void {
  const manifestPath = join(directory, 'skill.json')
  if (!existsSync(manifestPath)) {
    throw new ConfigError(
      'POST_WRITE_SKILL_PACKAGE_INVALID',
      `Generated skill package at ${directory} is missing skill.json`,
    )
  }
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new ConfigError(
      'POST_WRITE_SKILL_PACKAGE_INVALID',
      `Generated skill.json at ${directory} is invalid JSON: ${(error as Error).message}`,
    )
  }
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest)
  ) {
    throw new ConfigError(
      'POST_WRITE_SKILL_PACKAGE_INVALID',
      `Generated skill.json at ${directory} is not an object`,
    )
  }
  const publishing = (manifest as Record<string, unknown>)[
    'publishingInformation'
  ]
  const locales =
    publishing !== null && typeof publishing === 'object'
      ? (publishing as Record<string, unknown>)['locales']
      : undefined
  if (
    locales === null ||
    typeof locales !== 'object' ||
    Array.isArray(locales)
  ) {
    throw new ConfigError(
      'POST_WRITE_SKILL_PACKAGE_INVALID',
      `Generated skill.json at ${directory} is missing publishingInformation.locales`,
    )
  }

  const customDir = join(directory, 'interactionModels', 'custom')
  if (!existsSync(customDir) || !statSync(customDir).isDirectory()) {
    throw new ConfigError(
      'POST_WRITE_SKILL_PACKAGE_INVALID',
      `Generated skill package at ${directory} is missing interactionModels/custom`,
    )
  }
  const files = readdirSync(customDir).filter((name) => name.endsWith('.json'))
  for (const file of files) {
    const locale = basename(file, '.json')
    let model: unknown
    try {
      model = JSON.parse(readFileSync(join(customDir, file), 'utf8'))
    } catch (error) {
      throw new ConfigError(
        'POST_WRITE_SKILL_PACKAGE_INVALID',
        `Generated interaction model ${file} is invalid JSON: ${(error as Error).message}`,
      )
    }
    validateInteractionModel(
      locale as Parameters<typeof validateInteractionModel>[0],
      model,
    )
  }
}

function cleanupSetupStateBackups(setupStatePath: string): void {
  const directory = dirname(setupStatePath)
  const prefix = `${basename(setupStatePath)}.backup-`
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) {
      continue
    }
    const candidate = join(directory, entry)
    try {
      if (lstatSync(candidate).isFile()) {
        unlinkSync(candidate)
      }
    } catch {
      // Best-effort cleanup; obsolete setup backups never block finalization.
    }
  }
}

function cleanupSkillPackageBackups(skillPackagePath: string): void {
  const directory = dirname(skillPackagePath)
  const prefix = `${basename(skillPackagePath)}.backup-`
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) {
      continue
    }
    const candidate = join(directory, entry)
    try {
      if (lstatSync(candidate).isDirectory()) {
        rmSync(candidate, { recursive: true, force: true })
      }
    } catch {
      // Best-effort cleanup; obsolete package backups never block finalization.
    }
  }
}

function validateSetupStateFile(path: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ConfigError(
      'POST_WRITE_SETUP_STATE_INVALID',
      `Written setup state at ${path} is not valid JSON: ${(error as Error).message}`,
    )
  }
  const result = SetupStateSchema.safeParse(parsed)
  if (!result.success) {
    throw new ConfigError(
      'POST_WRITE_SETUP_STATE_INVALID',
      `Written setup state at ${path} is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    )
  }
}

export function applyTransaction(
  plan: TransactionPlan,
  options: TransactionApplyOptions = {},
): TransactionResult {
  const changed = plan.actions.length > 0
  if (options.dryRun === true || !changed) {
    return {
      changed,
      actions: plan.actions,
      backupPaths: [],
      ...(plan.input.skillPackagePath !== undefined
        ? { skillPackagePath: resolve(plan.input.skillPackagePath) }
        : {}),
    }
  }

  const configPath = resolve(plan.input.configPath)
  const packagePath =
    plan.input.skillPackagePath !== undefined
      ? resolve(plan.input.skillPackagePath)
      : undefined
  const setupStatePath =
    plan.input.setupStatePath !== undefined
      ? resolve(plan.input.setupStatePath)
      : undefined

  const writeConfigAction = plan.actions.find(
    (action): action is Extract<ConfigAction, { kind: 'write_config' }> =>
      action.kind === 'write_config',
  )
  const writePackageAction = plan.actions.find(
    (
      action,
    ): action is Extract<ConfigAction, { kind: 'write_skill_package' }> =>
      action.kind === 'write_skill_package',
  )
  const setupStateAction = plan.actions.find(
    (action) =>
      action.kind === 'write_setup_state' ||
      action.kind === 'delete_setup_state',
  )
  const configExistedBefore = existsSync(configPath)
  const draftMutation =
    writeConfigAction === undefined &&
    setupStateAction?.kind === 'write_setup_state' &&
    !configExistedBefore
  const removesPackageBackup =
    draftMutation ||
    (setupStateAction?.kind === 'delete_setup_state' && !configExistedBefore)

  // Preflight/conflict detection happens before any file is touched.
  for (const action of plan.actions) {
    if (action.kind === 'create_directory') {
      if (existsSync(action.path) && !statSync(action.path).isDirectory()) {
        throw new ConfigError(
          'DIRECTORY_CREATE_CONFLICT',
          `Cannot create directory at ${action.path}: a file already exists there`,
        )
      }
    }
  }
  if (writeConfigAction !== undefined) {
    assertNotSymlink(configPath, 'config')
    if (writeConfigAction.beforeSha256 === undefined) {
      if (existsSync(configPath)) {
        throw new ConfigError(
          'CONFIG_CONFLICT',
          `Config at ${configPath} changed while the plan was being prepared; no files were written`,
        )
      }
    } else {
      if (!existsSync(configPath)) {
        throw new ConfigError(
          'CONFIG_CONFLICT',
          `Config at ${configPath} was removed while the plan was being prepared; no files were written`,
        )
      }
      const current = sha256Text(readFileSync(configPath, 'utf8'))
      if (current !== writeConfigAction.beforeSha256) {
        throw new ConfigError(
          'CONFIG_CONFLICT',
          `Config at ${configPath} changed while the plan was being prepared; no files were written`,
        )
      }
    }
  }
  if (writePackageAction !== undefined && packagePath !== undefined) {
    assertNotSymlink(packagePath, 'skill package')
    if (existsSync(packagePath) && !statSync(packagePath).isDirectory()) {
      throw new ConfigError(
        'SKILL_PACKAGE_NOT_DIRECTORY',
        `Managed skill package path is not a directory: ${packagePath}`,
      )
    }
  }
  if (setupStateAction !== undefined && setupStatePath !== undefined) {
    assertNotSymlink(setupStatePath, 'setup state')
  }

  const backupPaths: string[] = []
  const createdDirectories: string[] = []
  let configBackup: string | undefined
  let packageBackup: string | undefined
  let packagePublished = false
  let setupStateBackup: string | undefined
  let setupStateExisted = false
  let stagingDir: string | undefined

  try {
    for (const action of plan.actions) {
      if (action.kind !== 'create_directory') {
        continue
      }
      const existed = existsSync(action.path)
      if (!existed) {
        mkdirSync(action.path, { recursive: true, mode: 0o700 })
        chmodSync(action.path, 0o700)
        createdDirectories.push(action.path)
      }
    }

    if (
      setupStateAction?.kind === 'write_setup_state' &&
      setupStatePath !== undefined
    ) {
      setupStateExisted = existsSync(setupStatePath)
      if (setupStateExisted) {
        setupStateBackup = copyBackup(setupStatePath)
        backupPaths.push(setupStateBackup)
      }
      writeFileAtomic(setupStatePath, plan.input.setupStateText ?? '', 0o600)
    }

    if (
      writeConfigAction !== undefined &&
      plan.input.configText !== undefined
    ) {
      if (existsSync(configPath)) {
        configBackup = copyBackup(configPath)
        backupPaths.push(configBackup)
      }
      writeFileAtomic(configPath, plan.input.configText, 0o600)
    }

    if (
      writePackageAction !== undefined &&
      packagePath !== undefined &&
      plan.input.skillPackageFiles !== undefined
    ) {
      const parent = dirname(packagePath)
      mkdirSync(parent, { recursive: true })
      stagingDir = join(
        parent,
        `.${basename(packagePath)}.staging-${String(process.pid)}-${Date.now().toString(36)}`,
      )
      rmSync(stagingDir, { recursive: true, force: true })
      writeSkillPackageTo(stagingDir, plan.input.skillPackageFiles)
      validateSkillPackageDirectory(stagingDir)

      if (existsSync(packagePath)) {
        packageBackup = backupPathFor(packagePath)
        renameSync(packagePath, packageBackup)
        if (!removesPackageBackup) {
          backupPaths.push(packageBackup)
        }
      }
      renameSync(stagingDir, packagePath)
      stagingDir = undefined
      packagePublished = true
      validateSkillPackageDirectory(packagePath)
    }

    if (writeConfigAction !== undefined) {
      validateConfigFile(configPath)
    }
    if (
      setupStateAction?.kind === 'write_setup_state' &&
      setupStatePath !== undefined
    ) {
      validateSetupStateFile(setupStatePath)
    }
    if (
      setupStateAction?.kind === 'delete_setup_state' &&
      setupStatePath !== undefined
    ) {
      if (existsSync(setupStatePath)) {
        unlinkSync(setupStatePath)
      }
      cleanupSetupStateBackups(setupStatePath)
      if (!configExistedBefore) {
        cleanupSkillPackageBackups(
          packagePath ?? join(dirname(configPath), 'skill-package'),
        )
      }
    }

    if (draftMutation && packageBackup !== undefined) {
      try {
        rmSync(packageBackup, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup; the draft skill package is already published.
      }
    }

    return {
      changed: true,
      actions: plan.actions,
      backupPaths,
      ...(packagePath !== undefined ? { skillPackagePath: packagePath } : {}),
    }
  } catch (error) {
    try {
      if (configBackup !== undefined && existsSync(configBackup)) {
        copyFileSync(configBackup, configPath)
        chmodSync(configPath, 0o600)
      } else if (writeConfigAction !== undefined && existsSync(configPath)) {
        unlinkSync(configPath)
      }
    } catch {
      // The original error is more useful; report the backup path below.
    }

    try {
      if (stagingDir !== undefined) {
        rmSync(stagingDir, { recursive: true, force: true })
      }
      if (packagePath !== undefined) {
        if (packageBackup !== undefined && existsSync(packageBackup)) {
          if (existsSync(packagePath)) {
            rmSync(packagePath, { recursive: true, force: true })
          }
          renameSync(packageBackup, packagePath)
        } else if (packagePublished && existsSync(packagePath)) {
          rmSync(packagePath, { recursive: true, force: true })
        }
      }
    } catch {
      // Best effort.
    }

    try {
      if (setupStatePath !== undefined) {
        if (setupStateBackup !== undefined && existsSync(setupStateBackup)) {
          copyFileSync(setupStateBackup, setupStatePath)
          chmodSync(setupStatePath, 0o600)
        } else if (
          setupStateAction !== undefined &&
          !setupStateExisted &&
          existsSync(setupStatePath)
        ) {
          unlinkSync(setupStatePath)
        }
      }
    } catch {
      // Best effort.
    }

    for (const directory of createdDirectories.reverse()) {
      try {
        if (existsSync(directory) && readdirSync(directory).length === 0) {
          rmSync(directory, { recursive: true, force: true })
        }
      } catch {
        // Best effort.
      }
    }

    if (error instanceof ConfigError) {
      if (backupPaths.length > 0) {
        throw new ConfigError(
          error.code,
          `${error.message}. Recovery backups: ${backupPaths.join(', ')}`,
        )
      }
      throw error
    }
    throw new ConfigError(
      'CONFIG_TRANSACTION_FAILED',
      `Configuration transaction failed: ${(error as Error).message}. Recovery backups: ${
        backupPaths.length > 0 ? backupPaths.join(', ') : '(none)'
      }`,
    )
  }
}

export function describeAction(action: ConfigAction): string {
  switch (action.kind) {
    case 'create_directory':
      return `Create directory ${action.path}`
    case 'write_config':
      return `Write config ${action.path}`
    case 'write_skill_package':
      return `Write Alexa skill package ${action.path}`
    case 'write_setup_state':
      return `Write setup state ${action.path}`
    case 'delete_setup_state':
      return `Remove setup state ${action.path}`
  }
}
