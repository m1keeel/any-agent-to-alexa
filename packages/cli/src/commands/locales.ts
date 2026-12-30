import {
  ConfigError,
  SUPPORTED_LOCALES,
  enabledLocalesOf,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  loadEditableState,
  isEditableState,
  type EditableState,
} from '../config/editable-state.js'
import { localeLabel, isSupportedLocale } from '../catalog/locales.js'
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

export interface LocaleCommandOptions extends CommandOptions {
  defaultLocale?: string
}

function ensureLoaded(ctx: CommandContext): EditableState | CommandResult {
  return loadEditableState(ctx)
}

function parseLocale(value: string): SupportedLocale {
  if (!isSupportedLocale(value)) {
    throw new ConfigError(
      'LOCALE_UNSUPPORTED',
      `Unsupported locale "${value}". Expected one of: ${SUPPORTED_LOCALES.join(', ')}.`,
    )
  }
  return value
}

function writeLocalesCandidate(
  draft: JsonRecord,
  enabled: readonly SupportedLocale[],
  defaultLocale: SupportedLocale,
): JsonRecord {
  const candidate = cloneRecord(draft)
  const alexa =
    candidate['alexa'] !== null && typeof candidate['alexa'] === 'object'
      ? (candidate['alexa'] as JsonRecord)
      : {}
  alexa['enabledLocales'] = [...enabled]
  alexa['defaultLocale'] = defaultLocale
  const names =
    alexa['invocationNames'] !== null &&
    typeof alexa['invocationNames'] === 'object' &&
    !Array.isArray(alexa['invocationNames'])
      ? (alexa['invocationNames'] as JsonRecord)
      : {}
  for (const locale of Object.keys(names)) {
    if (!enabled.includes(locale as SupportedLocale)) {
      delete names[locale]
    }
  }
  alexa['invocationNames'] = names
  candidate['alexa'] = alexa
  return candidate
}

async function applyLocalesChange(
  context: CommandContext,
  loaded: EditableState,
  candidate: JsonRecord,
  planLines: string[],
  humanLine: string,
): Promise<number> {
  return await runEditableMutation({
    ctx: context,
    target: loaded,
    candidateRaw: candidate,
    regenerateSkillPackage: true,
    planLines,
    humanLines: [humanLine],
    nextSteps: manualAlexaUpdateReminder(context.paths.configPath),
    requireConfirmation: false,
    skillPackagePath: context.paths.skillPackagePath,
  })
}

export async function runLocalesList(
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
  const defaultLocale = loaded.config.alexa.defaultLocale
  const rows = SUPPORTED_LOCALES.map((locale) => ({
    locale,
    label: localeLabel(locale),
    enabled: enabled.includes(locale),
    default: defaultLocale === locale,
  }))
  const human = formatTable(
    ['LOCALE', 'ENABLED', 'DEFAULT', 'LABEL'],
    rows.map((row) => [
      row.locale,
      String(row.enabled),
      String(row.default),
      row.label,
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

export async function runLocalesEnable(
  rawLocale: string,
  options: LocaleCommandOptions = {},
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
    const locale = parseLocale(rawLocale)
    const currentEnabled = enabledLocalesOf(loaded.config)
    const currentDefault = loaded.config.alexa.defaultLocale
    const enabled = currentEnabled.includes(locale)
      ? [...currentEnabled]
      : [...currentEnabled, locale]
    const candidate = writeLocalesCandidate(loaded.raw, enabled, currentDefault)
    return await applyLocalesChange(
      context,
      loaded,
      candidate,
      [`Enable locale ${locale}.`, 'Regenerate the local Alexa skill package.'],
      `Locale ${locale} enabled.`,
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runLocalesDisable(
  rawLocale: string,
  options: LocaleCommandOptions = {},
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
    const locale = parseLocale(rawLocale)
    const currentEnabled = enabledLocalesOf(loaded.config)
    let defaultLocale = loaded.config.alexa.defaultLocale
    if (!currentEnabled.includes(locale)) {
      throw new ConfigError(
        'LOCALE_NOT_ENABLED',
        `Locale ${locale} is not enabled.`,
      )
    }
    if (currentEnabled.length <= 1) {
      throw new ConfigError(
        'LOCALE_LAST_ENABLED',
        'At least one locale must remain enabled.',
      )
    }
    if (defaultLocale === locale) {
      if (options.defaultLocale !== undefined) {
        defaultLocale = parseLocale(options.defaultLocale)
        if (defaultLocale === locale) {
          throw new ConfigError(
            'LOCALE_DEFAULT_INVALID',
            'The replacement default locale must be different from the locale being disabled.',
          )
        }
      } else if (context.interactive && context.prompt !== null) {
        const selected = await context.prompt.select<SupportedLocale>({
          message: `Choose a new default locale before disabling ${locale}`,
          options: currentEnabled
            .filter((entry) => entry !== locale)
            .map((entry) => ({ value: entry, label: localeLabel(entry) })),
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
        defaultLocale = selected
      } else {
        throw new ConfigError(
          'LOCALE_DEFAULT_REQUIRED',
          `Cannot disable the default locale ${locale} without --default <locale>.`,
        )
      }
    }
    const enabled = currentEnabled.filter((entry) => entry !== locale)
    if (!enabled.includes(defaultLocale)) {
      enabled.push(defaultLocale)
    }
    const candidate = writeLocalesCandidate(loaded.raw, enabled, defaultLocale)
    return await applyLocalesChange(
      context,
      loaded,
      candidate,
      [
        `Disable locale ${locale}.`,
        `Default locale: ${defaultLocale}.`,
        'Regenerate the local Alexa skill package and remove the disabled model.',
      ],
      `Locale ${locale} disabled.`,
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}

export async function runLocalesDefault(
  rawLocale: string,
  options: LocaleCommandOptions = {},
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
    const locale = parseLocale(rawLocale)
    const currentEnabled = enabledLocalesOf(loaded.config)
    const enabled = currentEnabled.includes(locale)
      ? [...currentEnabled]
      : [...currentEnabled, locale]
    const candidate = writeLocalesCandidate(loaded.raw, enabled, locale)
    return await applyLocalesChange(
      context,
      loaded,
      candidate,
      [
        `Enable locale ${locale} if necessary.`,
        `Set ${locale} as the default locale.`,
        'Regenerate the local Alexa skill package.',
      ],
      `Default locale set to ${locale}.`,
    )
  } catch (error) {
    return emitResult(context.io, errorFromUnknown(context.paths, error), {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
}
