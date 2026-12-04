import { SUPPORTED_LOCALES, type SupportedLocale } from '@any-agent-alexa/core'

export interface LocaleCatalogEntry {
  locale: SupportedLocale
  language: 'Spanish' | 'English'
  region: string
  label: string
}

export const LOCALE_CATALOG: readonly LocaleCatalogEntry[] = [
  {
    locale: 'es-ES',
    language: 'Spanish',
    region: 'Spain',
    label: 'Spanish (Spain) — es-ES',
  },
  {
    locale: 'es-MX',
    language: 'Spanish',
    region: 'Mexico',
    label: 'Spanish (Mexico) — es-MX',
  },
  {
    locale: 'es-US',
    language: 'Spanish',
    region: 'United States',
    label: 'Spanish (United States) — es-US',
  },
  {
    locale: 'en-US',
    language: 'English',
    region: 'United States',
    label: 'English (United States) — en-US',
  },
]

export function localeLabel(locale: SupportedLocale): string {
  return (
    LOCALE_CATALOG.find((entry) => entry.locale === locale)?.label ?? locale
  )
}

export function isSupportedLocale(value: string): value is SupportedLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value)
}
