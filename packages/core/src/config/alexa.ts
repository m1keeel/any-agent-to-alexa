import { z } from 'zod'
import {
  DEFAULT_INVOCATION_NAMES,
  LOCALE_MANIFEST,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '../voice/locales-manifest.js'
import {
  getRegisteredVoiceCatalogs,
  resolveVoiceCatalog,
} from '../voice/catalog.js'
import type { BridgeConfig } from './index.js'

export { DEFAULT_INVOCATION_NAMES, SUPPORTED_LOCALES }

export const SupportedLocaleSchema = z.enum(SUPPORTED_LOCALES)

export const AlexaSslCertificateTypeSchema = z.enum(['Wildcard', 'Trusted'])
export type AlexaSslCertificateType = z.infer<
  typeof AlexaSslCertificateTypeSchema
>

export const AlexaPublishingConfigSchema = z.strictObject({
  provider: z.literal('ask-cli').default('ask-cli'),
  binary: z.string().trim().min(1).default('ask'),
  profile: z.string().trim().min(1).default('default'),
  vendorId: z.string().trim().min(1).optional(),
  buildPollIntervalMs: z.number().int().min(500).max(30000).default(3000),
  buildTimeoutMs: z.number().int().min(10000).max(300000).default(180000),
})
export type AlexaPublishingConfig = z.infer<typeof AlexaPublishingConfigSchema>

/**
 * Amazon platform wake words stay hardcoded in TypeScript so a community
 * locale catalog can never weaken platform compliance checks.
 */
export const PLATFORM_RESERVED_WORDS: ReadonlySet<string> = Object.freeze(
  new Set(['alexa', 'amazon', 'echo', 'skill', 'app']),
)

const WORD_PATTERN = /^[\p{Ll}]+(?:'[\p{Ll}]+)?$/u
const POSSESSIVE_PATTERN = /^[\p{Ll}]+'s$/u

export function normalizeInvocationName(input: string): string {
  return input.trim().replace(/\s+/gu, ' ').toLowerCase()
}

function baseWord(word: string): string {
  const apostrophe = word.indexOf("'")
  return apostrophe === -1 ? word : word.slice(0, apostrophe)
}

interface InvocationWordSets {
  reservedWords: Set<string>
  articlesAndPrepositions: Set<string>
}

function invocationWordSets(locale?: string): InvocationWordSets {
  const reservedWords = new Set<string>()
  const articlesAndPrepositions = new Set<string>()
  if (locale !== undefined) {
    const catalog = resolveVoiceCatalog(locale).invocation
    for (const word of catalog.reservedWords) {
      reservedWords.add(normalizeInvocationName(word))
    }
    for (const word of catalog.articlesAndPrepositions) {
      articlesAndPrepositions.add(normalizeInvocationName(word))
    }
    return { reservedWords, articlesAndPrepositions }
  }
  for (const catalog of getRegisteredVoiceCatalogs()) {
    for (const word of catalog.invocation.reservedWords) {
      reservedWords.add(normalizeInvocationName(word))
    }
    for (const word of catalog.invocation.articlesAndPrepositions) {
      articlesAndPrepositions.add(normalizeInvocationName(word))
    }
  }
  return { reservedWords, articlesAndPrepositions }
}

/**
 * Validates an invocation name. Without a locale it fails closed against the
 * union of all registered catalog invocation sets; with a locale it uses only
 * that locale's catalog so unrelated languages never false-positive.
 */
export function validateInvocationName(
  input: string,
  ctx: z.RefinementCtx,
  path: Array<string | number> = [],
  locale?: string,
): void {
  const normalized = normalizeInvocationName(input)
  if (normalized.length < 3 || normalized.length > 50) {
    ctx.addIssue({
      code: 'custom',
      path,
      message: 'Invocation names must be between 3 and 50 characters.',
    })
    return
  }

  const words = normalized.split(' ')
  if (words.length < 2 || words.length > 6) {
    ctx.addIssue({
      code: 'custom',
      path,
      message:
        'Invocation names must contain 2 to 6 words using lowercase letters and spaces; "my coding agent" is a valid example.',
    })
    return
  }

  const wordSets = invocationWordSets(locale)
  for (const word of words) {
    if (word === '' || !WORD_PATTERN.test(word)) {
      ctx.addIssue({
        code: 'custom',
        path,
        message:
          'Invocation names may only use lowercase letters and single spaces (apostrophes are only allowed in en-US possessives); "my coding agent" is a valid example.',
      })
      return
    }
    const base = baseWord(word)
    if (
      PLATFORM_RESERVED_WORDS.has(base) ||
      wordSets.reservedWords.has(base) ||
      wordSets.reservedWords.has(word)
    ) {
      ctx.addIssue({
        code: 'custom',
        path,
        message:
          'Invocation names must not contain reserved wake words such as "alexa", "amazon", "echo", "skill" or "app".',
      })
      return
    }
  }

  if (words.length === 2) {
    const banned = words.find(
      (word) =>
        wordSets.articlesAndPrepositions.has(word) ||
        wordSets.articlesAndPrepositions.has(baseWord(word)),
    )
    if (banned !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path,
        message:
          'Two-word invocation names must not use an article or preposition ("the", "a", "de", "para", etc.).',
      })
    }
  }
}

export function validateInvocationNameForLocale(
  value: string,
  locale: string,
  ctx: z.RefinementCtx,
  path: Array<string | number> = [],
): void {
  validateInvocationName(value, ctx, path, locale)
  const normalized = normalizeInvocationName(value)
  const words = normalized.split(' ')
  for (const word of words) {
    if (!word.includes("'")) {
      continue
    }
    if (locale !== 'en-US') {
      ctx.addIssue({
        code: 'custom',
        path,
        message:
          'Apostrophes are only allowed in English possessive words for en-US.',
      })
      return
    }
    if (!POSSESSIVE_PATTERN.test(word)) {
      ctx.addIssue({
        code: 'custom',
        path,
        message:
          'English invocation names may only use an apostrophe in a possessive such as "dog\'s".',
      })
      return
    }
  }
}

export const InvocationNameSchema = z
  .string()
  .transform((value) => normalizeInvocationName(value))
  .pipe(
    z
      .string()
      .min(3)
      .max(50)
      .superRefine((value, ctx) => {
        validateInvocationName(value, ctx)
      }),
  )

function invocationNameSchemaForLocale(locale: SupportedLocale) {
  return z
    .string()
    .transform((value) => normalizeInvocationName(value))
    .pipe(
      z
        .string()
        .min(3)
        .max(50)
        .superRefine((value, ctx) => {
          validateInvocationNameForLocale(value, locale, ctx)
        }),
    )
}

export const SupportedLocaleListSchema = z
  .array(SupportedLocaleSchema)
  .min(1)
  .refine((locales) => new Set(locales).size === locales.length, {
    message: 'enabledLocales must not contain duplicates',
  })

type InvocationNamesShape = Record<
  SupportedLocale,
  z.ZodOptional<ReturnType<typeof invocationNameSchemaForLocale>>
>

export const InvocationNamesSchema = z
  .strictObject(
    Object.fromEntries(
      LOCALE_MANIFEST.map((entry) => [
        entry.locale,
        invocationNameSchemaForLocale(entry.locale).optional(),
      ]),
    ) as InvocationNamesShape,
  )
  .prefault({})

export const AlexaEndpointUrlSchema = z.url().superRefine((value, ctx) => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: 'endpointUrl must be a valid HTTPS URL ending in /alexa',
    })
    return
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname.replace(/\/$/, '') !== '/alexa'
  ) {
    ctx.addIssue({
      code: 'custom',
      message:
        'endpointUrl must be an HTTPS URL ending in /alexa, without credentials, query, or fragment',
    })
  }
})

export function defaultInvocationName(locale: SupportedLocale): string {
  return DEFAULT_INVOCATION_NAMES[locale]
}

export function enabledLocalesOf(config: BridgeConfig): SupportedLocale[] {
  return config.alexa.enabledLocales ?? [config.alexa.defaultLocale]
}

export function invocationNameOf(
  config: BridgeConfig,
  locale: SupportedLocale,
): string {
  if (!enabledLocalesOf(config).includes(locale)) {
    return defaultInvocationName(locale)
  }
  return config.alexa.invocationNames[locale] ?? defaultInvocationName(locale)
}
