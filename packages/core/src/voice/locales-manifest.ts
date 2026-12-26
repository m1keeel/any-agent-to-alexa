import manifestJson from './locales-manifest.json' with { type: 'json' }

export type SupportedLocale = 'es-ES' | 'es-MX' | 'es-US' | 'en-US'

export interface LocaleManifestEntry {
  locale: SupportedLocale
  voiceCatalog: string
  language: string
  region: string
  label: string
  defaultInvocationName: string
}

interface LocaleManifestFile {
  locales: LocaleManifestEntry[]
}

const MANIFEST = manifestJson as LocaleManifestFile

export const LOCALE_MANIFEST: readonly LocaleManifestEntry[] = Object.freeze(
  MANIFEST.locales.map((entry) => Object.freeze({ ...entry })),
)

export const SUPPORTED_LOCALES = LOCALE_MANIFEST.map(
  (entry) => entry.locale,
) as unknown as readonly [SupportedLocale, ...SupportedLocale[]]

export const DEFAULT_INVOCATION_NAMES: Readonly<
  Record<SupportedLocale, string>
> = Object.freeze(
  Object.fromEntries(
    LOCALE_MANIFEST.map((entry) => [entry.locale, entry.defaultInvocationName]),
  ) as Record<SupportedLocale, string>,
)

export function localeEntryOf(locale: string): LocaleManifestEntry | undefined {
  const normalized = locale.trim().replaceAll('_', '-').toLowerCase()
  return LOCALE_MANIFEST.find(
    (entry) => entry.locale.toLowerCase() === normalized,
  )
}
