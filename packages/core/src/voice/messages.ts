import type { SupportedLocale } from '../contracts/index.js'
import {
  normalizeLocaleTag,
  primaryLanguageSubtag,
  resolveVoiceCatalog,
  type DialogKey,
  type FormatterKey,
  type FormatterTextKey,
  type MessageKey,
  type VoiceDialogCatalog,
  type VoiceFormatterCatalog,
} from './catalog.js'
import { LOCALE_MANIFEST } from './locales-manifest.js'

export type { MessageKey } from './catalog.js'

/**
 * Returns the spoken message for `key`, replacing `{placeholder}` tokens with
 * the supplied values in a single pass. Replacement values are inserted
 * verbatim, so `$&` and similar patterns stay literal and a value can never be
 * substituted by a later placeholder.
 */
export function message(
  locale: string,
  key: MessageKey,
  values: Record<string, string> = {},
): string {
  return fillTemplate(resolveVoiceCatalog(locale).messages[key], values)
}

export function formatterText(locale: string, key: FormatterTextKey): string {
  return resolveVoiceCatalog(locale).formatter[key] as string
}

export function formatterValue<K extends FormatterKey>(
  locale: string,
  key: K,
): VoiceFormatterCatalog[K] {
  return resolveVoiceCatalog(locale).formatter[key]
}

export function dialogStrings(locale: string): VoiceDialogCatalog {
  return resolveVoiceCatalog(locale).dialog
}

function fillTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? (values[name] ?? match) : match,
  )
}

export function dialogMessage(
  locale: string,
  key: DialogKey,
  values: Record<string, string> = {},
): string {
  return fillTemplate(resolveVoiceCatalog(locale).dialog[key], values)
}

/**
 * Maps any locale to one of the speech languages supported by the Alexa
 * skill. This only selects the Polly voice language; spoken text is resolved
 * separately through the catalog.
 */
export function speechLanguage(locale: string): SupportedLocale {
  const normalized = normalizeLocaleTag(locale)
  const exact = LOCALE_MANIFEST.find(
    (entry) => entry.locale.toLowerCase() === normalized,
  )
  if (exact !== undefined) {
    return exact.locale
  }
  const primary = primaryLanguageSubtag(normalized)
  const byVoiceCatalog = LOCALE_MANIFEST.find(
    (entry) => entry.voiceCatalog === primary,
  )
  if (byVoiceCatalog !== undefined) {
    return byVoiceCatalog.locale
  }
  return 'en-US'
}
