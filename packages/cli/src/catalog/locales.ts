import {
  LOCALE_MANIFEST,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '@any-agent-alexa/core'

export interface LocaleCatalogEntry {
  locale: SupportedLocale
  language: string
  region: string
  label: string
}

export const LOCALE_CATALOG: readonly LocaleCatalogEntry[] =
  LOCALE_MANIFEST.map((entry) => ({
    locale: entry.locale,
    language: entry.language,
    region: entry.region,
    label: entry.label,
  }))

export function localeLabel(locale: SupportedLocale): string {
  return (
    LOCALE_CATALOG.find((entry) => entry.locale === locale)?.label ?? locale
  )
}

export function isSupportedLocale(value: string): value is SupportedLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value)
}
