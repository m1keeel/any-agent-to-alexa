import {
  ConfigError,
  InvocationNamesSchema,
  defaultInvocationName,
  enabledLocalesOf,
  normalizeInvocationName,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  loadEditableState,
  isEditableState,
  type EditableState,
} from '../config/editable-state.js'
import { isSupportedLocale, localeLabel } from '../catalog/locales.js'
import { cloneRecord, type JsonRecord } from '../setup/planner.js'
import { manualAlexaUpdateReminder } from '../setup/next-steps.js'
import { formatTable } from '../ui/output.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  runEditableMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'

export interface InvocationCommandOptions extends CommandOptions {
  locale?: string
}

function ensureLoaded(ctx: CommandContext): EditableState | CommandResult {
  return loadEditableState(ctx)
}

function parseLocale(value: string | undefined): SupportedLocale {
  if (value === undefined || !isSupportedLocale(value)) {
    throw new ConfigError(
      'LOCALE_INVALID',
      `Pass a supported --locale (es-ES, es-MX, es-US or en-US).`,
    )
  }
  return value
}

function ensureEnabled(
  enabled: readonly SupportedLocale[],
  locale: SupportedLocale,
): void {
  if (!enabled.includes(locale)) {
    throw new ConfigError(
      'LOCALE_NOT_ENABLED',
      `Run 'aata locales enable ${locale}' first.`,
    )
  }
}

async function applyInvocationChange(
  context: CommandContext,
  loaded: EditableState,
  candidate: JsonRecord,
  planLines: string[],
  humanLine: string,
  requireConfirmation: boolean,
): Promise<number> {
  return await runEditableMutation({
    ctx: context,
    target: loaded,
    candidateRaw: candidate,
    regenerateSkillPackage: true,
    planLines,
    humanLines: [humanLine],
    nextSteps: manualAlexaUpdateReminder(context.paths.configPath),
    requireConfirmation,
    skillPackagePath: context.paths.skillPackagePath,
  })
}

export async function runInvocationShow(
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
  const enabled = enabledLocalesOf(loaded.config)
  const names = loaded.config.alexa.invocationNames
  const rows = enabled.map((locale) => {
    const override = names[locale]
    return {
      locale,
      label: localeLabel(locale),
      invocationName: override ?? defaultInvocationName(locale),
      source: override !== undefined ? 'override' : 'default',
    }
  })
  const human = formatTable(
    ['LOCALE', 'INVOCATION', 'SOURCE'],
    rows.map((row) => [row.locale, row.invocationName, row.source]),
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

export async function runInvocationSet(
  phraseParts: readonly string[],
  options: InvocationCommandOptions = {},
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
    const locale = parseLocale(options.locale)
    ensureEnabled(enabledLocalesOf(loaded.config), locale)
    const phrase = phraseParts.join(' ').trim()
    if (phrase === '') {
      throw new ConfigError(
        'INVOCATION_REQUIRED',
        'Provide an invocation phrase, for example: aata invocation set --locale en-US my coding agent',
      )
    }
    const validation = InvocationNamesSchema.safeParse({ [locale]: phrase })
    if (!validation.success) {
      throw new ConfigError(
        'INVOCATION_INVALID',
        validation.error.issues[0]?.message ?? 'Invalid invocation name.',
      )
    }
    const normalized = normalizeInvocationName(phrase)
    const candidate = cloneRecord(loaded.raw)
    const alexa = candidate['alexa'] as JsonRecord
    const names = (alexa['invocationNames'] as JsonRecord) ?? {}
    names[locale] = normalized
    alexa['invocationNames'] = names
    candidate['alexa'] = alexa
    return await applyInvocationChange(
      context,
      loaded,
      candidate,
      [
        `Set invocation name for ${locale} to "${normalized}".`,
        'Regenerate the local Alexa skill package.',
      ],
      `Invocation name for ${locale} set to "${normalized}".`,
      false,
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runInvocationReset(
  options: InvocationCommandOptions = {},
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
    const locale = parseLocale(options.locale)
    ensureEnabled(enabledLocalesOf(loaded.config), locale)
    const candidate = cloneRecord(loaded.raw)
    const alexa = candidate['alexa'] as JsonRecord
    const names =
      alexa['invocationNames'] !== null &&
      typeof alexa['invocationNames'] === 'object' &&
      !Array.isArray(alexa['invocationNames'])
        ? (alexa['invocationNames'] as JsonRecord)
        : {}
    delete names[locale]
    alexa['invocationNames'] = names
    candidate['alexa'] = alexa
    return await applyInvocationChange(
      context,
      loaded,
      candidate,
      [
        `Reset invocation name for ${locale} to "${defaultInvocationName(locale)}".`,
        'Regenerate the local Alexa skill package.',
      ],
      `Invocation name for ${locale} reset to the default.`,
      true,
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}
