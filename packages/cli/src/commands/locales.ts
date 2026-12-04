import {
  ConfigError,
  SUPPORTED_LOCALES,
  enabledLocalesOf,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import { localeLabel, isSupportedLocale } from '../catalog/locales.js'
import {
  cloneRecord,
  packageMatches,
  projectPackage,
  rawSettings,
  type JsonRecord,
} from '../setup/planner.js'
import { manualAlexaUpdateReminder } from '../setup/next-steps.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  runMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'

export interface LocaleCommandOptions extends CommandOptions {
  defaultLocale?: string
}

function ensureLoaded(ctx: CommandContext):
  | {
      raw: JsonRecord
      sha256: string
      enabled: SupportedLocale[]
      defaultLocale: SupportedLocale
    }
  | CommandResult {
  try {
    const { loaded, config } = ctx.store.loadValidated()
    return {
      raw: loaded.raw,
      sha256: loaded.sha256,
      enabled: enabledLocalesOf(config),
      defaultLocale: config.alexa.defaultLocale,
    }
  } catch (error) {
    return errorFromUnknown(ctx.paths, error)
  }
}

function isLoaded(
  value:
    | {
        raw: JsonRecord
        sha256: string
        enabled: SupportedLocale[]
        defaultLocale: SupportedLocale
      }
    | CommandResult,
): value is {
  raw: JsonRecord
  sha256: string
  enabled: SupportedLocale[]
  defaultLocale: SupportedLocale
} {
  return !('status' in value)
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
  loaded: { raw: JsonRecord; sha256: string },
  candidate: JsonRecord,
  planLines: string[],
  humanLine: string,
): Promise<number> {
  const configText = context.store.serialize(candidate)
  const configChanged =
    configText !== JSON.stringify(loaded.raw, null, 2) + '\n'
  const settings = rawSettings(candidate)
  const files = projectPackage(settings)
  const packageChanged = !packageMatches(files, context.paths.skillPackagePath)
  return await runMutation({
    ctx: context,
    candidateRaw: candidate,
    transaction: {
      configPath: context.paths.configPath,
      ...(configChanged
        ? { configText, configBeforeSha256: loaded.sha256 }
        : {}),
      ...(packageChanged
        ? {
            skillPackagePath: context.paths.skillPackagePath,
            skillPackageFiles: files,
          }
        : {}),
    },
    planLines,
    humanLines: [humanLine],
    nextSteps: manualAlexaUpdateReminder(),
    requireConfirmation: false,
    skillPackagePath: context.paths.skillPackagePath,
  })
}

export async function runLocalesList(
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
  const rows = SUPPORTED_LOCALES.map((locale) => ({
    locale,
    label: localeLabel(locale),
    enabled: loaded.enabled.includes(locale),
    default: loaded.defaultLocale === locale,
  }))
  const human = [
    'LOCALE\tENABLED\tDEFAULT\tLABEL',
    ...rows.map(
      (row) =>
        `${row.locale}\t${String(row.enabled)}\t${String(row.default)}\t${row.label}`,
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

export async function runLocalesEnable(
  rawLocale: string,
  options: LocaleCommandOptions = {},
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
    const locale = parseLocale(rawLocale)
    const enabled = loaded.enabled.includes(locale)
      ? [...loaded.enabled]
      : [...loaded.enabled, locale]
    const candidate = writeLocalesCandidate(
      loaded.raw,
      enabled,
      loaded.defaultLocale,
    )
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
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const locale = parseLocale(rawLocale)
    if (!loaded.enabled.includes(locale)) {
      throw new ConfigError(
        'LOCALE_NOT_ENABLED',
        `Locale ${locale} is not enabled.`,
      )
    }
    if (loaded.enabled.length <= 1) {
      throw new ConfigError(
        'LOCALE_LAST_ENABLED',
        'At least one locale must remain enabled.',
      )
    }
    let defaultLocale = loaded.defaultLocale
    if (loaded.defaultLocale === locale) {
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
          options: loaded.enabled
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
    const enabled = loaded.enabled.filter((entry) => entry !== locale)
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
  if (!isLoaded(loaded)) {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }
  try {
    const locale = parseLocale(rawLocale)
    const enabled = loaded.enabled.includes(locale)
      ? [...loaded.enabled]
      : [...loaded.enabled, locale]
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
