import { ConfigError, type BridgeConfig } from '@any-agent-alexa/core'
import type { CommandResult } from '../ui/output.js'
import type { CliPaths } from '../commands/common.js'
import type { ConfigStore } from './store.js'
import { loadSetupState, type SetupState } from './setup-state.js'
import {
  assembleFinalConfig,
  cloneRecord,
  ensureDraftShape,
  type JsonRecord,
} from '../setup/planner.js'

export const SYNTHETIC_APP_ID = 'aata-synthetic-application-id'
export const SYNTHETIC_USER_ID = 'aata-synthetic-user-id'

export type EditableState =
  | {
      mode: 'config'
      raw: JsonRecord
      config: BridgeConfig
      sha256: string
    }
  | {
      mode: 'setup'
      raw: JsonRecord
      config: BridgeConfig
      state: SetupState
      applicationId?: string
      allowedUserIds: string[]
    }

export interface EditableStateContext {
  paths: CliPaths
  store: ConfigStore
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

export function stripSetupIdentity(draft: JsonRecord): JsonRecord {
  const clean = cloneRecord(draft)
  const alexa = record(clean['alexa'])
  delete alexa['applicationId']
  delete alexa['allowedUserIds']
  if (Object.keys(alexa).length > 0 || 'alexa' in clean) {
    clean['alexa'] = alexa
  }
  return clean
}

export function setupConfigView(
  draft: JsonRecord,
  applicationId: string | undefined,
  allowedUserIds: readonly string[],
): JsonRecord {
  const resolvedAppId =
    applicationId !== undefined && applicationId.trim() !== ''
      ? applicationId.trim()
      : SYNTHETIC_APP_ID
  const resolvedUsers =
    allowedUserIds.length > 0 ? allowedUserIds : [SYNTHETIC_USER_ID]
  return assembleFinalConfig(cloneRecord(draft), resolvedAppId, resolvedUsers)
}

export function validateSetupDraft(
  store: ConfigStore,
  draft: JsonRecord,
  applicationId: string | undefined,
  allowedUserIds: readonly string[],
): BridgeConfig {
  return store.validate(
    setupConfigView(stripSetupIdentity(draft), applicationId, allowedUserIds),
  )
}

export function isEditableState(
  value: EditableState | CommandResult,
): value is EditableState {
  return !('status' in value)
}

function failure(paths: CliPaths, error: unknown): CommandResult {
  const code = error instanceof ConfigError ? error.code : 'INTERNAL_ERROR'
  return {
    status: 'error',
    actions: [],
    changed: false,
    configPath: paths.configPath,
    error: { code, message: (error as Error).message },
  }
}

export function loadEditableState(
  ctx: EditableStateContext,
): EditableState | CommandResult {
  try {
    const loaded = ctx.store.load()
    if (loaded.exists) {
      const config = ctx.store.validate(loaded.raw)
      return {
        mode: 'config',
        raw: loaded.raw,
        config,
        sha256: loaded.sha256,
      }
    }
    const state = loadSetupState(ctx.paths.setupStatePath)
    if (state !== null) {
      const raw = ensureDraftShape(
        stripSetupIdentity(state.draft),
        ctx.paths.configPath,
      )
      const allowedUserIds = [...state.allowedUserIds]
      const config = validateSetupDraft(
        ctx.store,
        raw,
        state.applicationId,
        allowedUserIds,
      )
      return {
        mode: 'setup',
        raw,
        config,
        state,
        ...(state.applicationId !== undefined
          ? { applicationId: state.applicationId }
          : {}),
        allowedUserIds,
      }
    }
    return {
      status: 'error',
      actions: [],
      changed: false,
      configPath: ctx.paths.configPath,
      error: {
        code: 'CONFIG_OR_SETUP_REQUIRED',
        message:
          "No config.json or setup.json was found. Run 'aata setup init' or 'aata setup' first.",
      },
    }
  } catch (error) {
    return failure(ctx.paths, error)
  }
}
