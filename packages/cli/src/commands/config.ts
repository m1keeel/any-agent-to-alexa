import type { JsonRecord } from '../setup/planner.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  type CommandOptions,
} from './common.js'

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

export async function runConfigPath(
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  return emitResult(
    context.io,
    {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      data: { path: context.paths.configPath },
    },
    {
      json: context.options.json === true,
      humanLines: [context.paths.configPath],
      nonInteractive: !context.interactive,
    },
  )
}

export async function runConfigShow(
  options: CommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    const [
      { redactSecrets },
      { isEditableState, loadEditableState },
      { cloneRecord },
    ] = await Promise.all([
      import('../config/redact.js'),
      import('../config/editable-state.js'),
      import('../setup/planner.js'),
    ])
    const state = loadEditableState(context)
    if (!isEditableState(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }
    let view: JsonRecord
    if (state.mode === 'config') {
      view = cloneRecord(state.config) as unknown as JsonRecord
    } else {
      view = cloneRecord(state.config) as unknown as JsonRecord
      const alexa = record(view['alexa'])
      alexa['applicationId'] = state.applicationId ?? null
      alexa['allowedUserIds'] = [...state.allowedUserIds]
      view['alexa'] = alexa
    }
    const redacted = redactSecrets(view) as JsonRecord
    const data = { ...redacted, mode: state.mode }
    const serialized = JSON.stringify(data, null, 2)
    return emitResult(
      context.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        data,
      },
      {
        json: context.options.json === true,
        humanLines: [serialized],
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
