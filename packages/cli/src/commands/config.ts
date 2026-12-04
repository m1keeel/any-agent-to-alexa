import { redactSecrets } from '../config/redact.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  type CommandOptions,
} from './common.js'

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
    const { config } = context.store.loadValidated()
    const redacted = redactSecrets(config)
    const serialized = JSON.stringify(redacted, null, 2)
    return emitResult(
      context.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        data: redacted,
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
