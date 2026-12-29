import { z } from 'zod'
import enJson from './locales/en.json' with { type: 'json' }
import esJson from './locales/es.json' with { type: 'json' }

/**
 * Voice catalog types are derived from the English reference catalog so that
 * key changes in `locales/en.json` flow into every consumer's types. The test
 * suite enforces key and placeholder parity for the other catalogs.
 */
export type MessageKey = keyof typeof enJson.messages
export type FormatterKey = keyof typeof enJson.formatter
export type DialogKey = keyof typeof enJson.dialog
export type RoutingKey = keyof typeof enJson.routing
export type InvocationKey = keyof typeof enJson.invocation

type FormatterValue<K extends FormatterKey> =
  (typeof enJson.formatter)[K] extends boolean ? boolean : string

export type VoiceMessagesCatalog = Record<MessageKey, string>
export type VoiceFormatterCatalog = {
  [K in FormatterKey]: FormatterValue<K>
}
export type FormatterTextKey = {
  [K in FormatterKey]: (typeof enJson.formatter)[K] extends boolean ? never : K
}[FormatterKey]
export type VoiceDialogCatalog = Record<DialogKey, string>

export interface VoiceRoutingCatalog {
  leadingNoise: string[]
  postAgentConnectors: string[]
  commonWords: string[]
  targetFillers: string[]
  singleTargetFillers: string[]
  agentKeywords: string[]
  workspaceKeywords: string[]
  compoundSeparators: string[]
  reverseCompoundSeparators: string[]
  switchVerbs: string[]
  commandLeadingWrappers: string[]
  statusPhrases: string[]
  resultPhrases: string[]
  cancelPhrases: string[]
  newConversationPhrases: string[]
}

export interface VoiceInvocationCatalog {
  reservedWords: string[]
  articlesAndPrepositions: string[]
}

export interface VoiceLocaleCatalog {
  messages: VoiceMessagesCatalog
  formatter: VoiceFormatterCatalog
  dialog: VoiceDialogCatalog
  routing: VoiceRoutingCatalog
  invocation: VoiceInvocationCatalog
}

export interface PartialVoiceRoutingCatalog {
  leadingNoise?: string[]
  postAgentConnectors?: string[]
  commonWords?: string[]
  targetFillers?: string[]
  singleTargetFillers?: string[]
  agentKeywords?: string[]
  workspaceKeywords?: string[]
  compoundSeparators?: string[]
  reverseCompoundSeparators?: string[]
  switchVerbs?: string[]
  commandLeadingWrappers?: string[]
  statusPhrases?: string[]
  resultPhrases?: string[]
  cancelPhrases?: string[]
  newConversationPhrases?: string[]
}

export interface PartialVoiceInvocationCatalog {
  reservedWords?: string[]
  articlesAndPrepositions?: string[]
}

export interface PartialVoiceLocaleCatalog {
  messages?: Partial<VoiceMessagesCatalog>
  formatter?: Partial<VoiceFormatterCatalog>
  dialog?: Partial<VoiceDialogCatalog>
  routing?: PartialVoiceRoutingCatalog
  invocation?: PartialVoiceInvocationCatalog
}

export const DEFAULT_FALLBACK_LOCALE = 'en'

/**
 * Conservative BCP-47 shape: a 2–3 letter primary language subtag followed by
 * optional 2–8 character subtags.
 */
const LOCALE_TAG_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/

const MESSAGE_KEYS = Object.keys(enJson.messages) as MessageKey[]
const FORMATTER_KEYS = Object.keys(enJson.formatter) as FormatterKey[]
const DIALOG_KEYS = Object.keys(enJson.dialog) as DialogKey[]
const ROUTING_KEYS = Object.keys(enJson.routing) as RoutingKey[]

const RAW_FORMATTER = enJson.formatter as Record<FormatterKey, unknown>

type CompleteShape<K extends string> = { [P in K]: z.ZodString }
type PartialShape<K extends string> = { [P in K]: z.ZodOptional<z.ZodString> }

function completeShape<K extends string>(keys: readonly K[]): CompleteShape<K> {
  return Object.fromEntries(
    keys.map((key) => [key, z.string().min(1)]),
  ) as CompleteShape<K>
}

function partialShape<K extends string>(keys: readonly K[]): PartialShape<K> {
  return Object.fromEntries(
    keys.map((key) => [key, z.string().min(1).optional()]),
  ) as PartialShape<K>
}

function formatterCompleteShape(): Record<
  FormatterKey,
  z.ZodString | z.ZodBoolean
> {
  return Object.fromEntries(
    FORMATTER_KEYS.map((key) => [
      key,
      typeof RAW_FORMATTER[key] === 'boolean' ? z.boolean() : z.string().min(1),
    ]),
  ) as Record<FormatterKey, z.ZodString | z.ZodBoolean>
}

function formatterPartialShape(): Record<
  FormatterKey,
  z.ZodOptional<z.ZodString | z.ZodBoolean>
> {
  return Object.fromEntries(
    FORMATTER_KEYS.map((key) => [
      key,
      (typeof RAW_FORMATTER[key] === 'boolean'
        ? z.boolean()
        : z.string().min(1)
      ).optional(),
    ]),
  ) as Record<FormatterKey, z.ZodOptional<z.ZodString | z.ZodBoolean>>
}

const NonEmptyStringListSchema = z.array(z.string().trim().min(1)).min(1)
const ReservedStringListSchema = z.array(z.string().trim().min(1))
const ReverseCompoundSeparatorsSchema = z
  .array(z.string().trim().min(1))
  .default([])
const VoiceRoutingCatalogSchema = z.strictObject(
  Object.fromEntries(
    ROUTING_KEYS.map((key) => [
      key,
      key === 'reverseCompoundSeparators'
        ? ReverseCompoundSeparatorsSchema
        : NonEmptyStringListSchema,
    ]),
  ),
) as unknown as z.ZodType<VoiceRoutingCatalog>

const VoiceInvocationCatalogSchema = z.strictObject({
  reservedWords: ReservedStringListSchema,
  articlesAndPrepositions: NonEmptyStringListSchema,
}) as unknown as z.ZodType<VoiceInvocationCatalog>

/**
 * Validates that a catalog contains every key of the reference catalog
 * (completeness), no unknown keys (typo protection) and no empty strings
 * (untranslated placeholders).
 */
export const VoiceLocaleCatalogSchema = z.strictObject({
  messages: z.strictObject(
    completeShape(MESSAGE_KEYS),
  ) as unknown as z.ZodType<VoiceMessagesCatalog>,
  formatter: z.strictObject(
    formatterCompleteShape(),
  ) as unknown as z.ZodType<VoiceFormatterCatalog>,
  dialog: z.strictObject(
    completeShape(DIALOG_KEYS),
  ) as unknown as z.ZodType<VoiceDialogCatalog>,
  routing: VoiceRoutingCatalogSchema,
  invocation: VoiceInvocationCatalogSchema,
}) as unknown as z.ZodType<VoiceLocaleCatalog>

/**
 * English reference catalog. Built-in locale files are validated by the test
 * suite (`VoiceLocaleCatalogSchema`), so module load skips redundant parsing.
 */
const REFERENCE_CATALOG: VoiceLocaleCatalog = deepFreezeCatalog(
  enJson as unknown as VoiceLocaleCatalog,
)

let partialVoiceLocaleCatalogSchema:
  z.ZodType<PartialVoiceLocaleCatalog> | undefined

function getPartialVoiceLocaleCatalogSchema(): z.ZodType<PartialVoiceLocaleCatalog> {
  if (partialVoiceLocaleCatalogSchema === undefined) {
    const PartialReverseCompoundSeparatorsSchema = z
      .array(z.string().trim().min(1))
      .optional()
    const PartialVoiceRoutingCatalogSchema = z.strictObject(
      Object.fromEntries(
        ROUTING_KEYS.map((key) => [
          key,
          key === 'reverseCompoundSeparators'
            ? PartialReverseCompoundSeparatorsSchema
            : NonEmptyStringListSchema.optional(),
        ]),
      ),
    ) as unknown as z.ZodType<PartialVoiceRoutingCatalog>
    const PartialVoiceInvocationCatalogSchema = z.strictObject({
      reservedWords: ReservedStringListSchema.optional(),
      articlesAndPrepositions: NonEmptyStringListSchema.optional(),
    }) as unknown as z.ZodType<PartialVoiceInvocationCatalog>
    const PartialMessagesCatalogSchema = z.strictObject(
      partialShape(MESSAGE_KEYS),
    ) as unknown as z.ZodType<Partial<VoiceMessagesCatalog>>
    const PartialFormatterCatalogSchema = z.strictObject(
      formatterPartialShape(),
    ) as unknown as z.ZodType<Partial<VoiceFormatterCatalog>>
    const PartialDialogCatalogSchema = z.strictObject(
      partialShape(DIALOG_KEYS),
    ) as unknown as z.ZodType<Partial<VoiceDialogCatalog>>

    partialVoiceLocaleCatalogSchema = z.strictObject({
      messages: PartialMessagesCatalogSchema.optional(),
      formatter: PartialFormatterCatalogSchema.optional(),
      dialog: PartialDialogCatalogSchema.optional(),
      routing: PartialVoiceRoutingCatalogSchema.optional(),
      invocation: PartialVoiceInvocationCatalogSchema.optional(),
    }) as unknown as z.ZodType<PartialVoiceLocaleCatalog>
  }
  return partialVoiceLocaleCatalogSchema
}

const catalogMap = new Map<string, VoiceLocaleCatalog>()
let catalogRevision = 0

export function voiceCatalogRevision(): number {
  return catalogRevision
}

export function normalizeLocaleTag(locale: string): string {
  return locale.trim().replaceAll('_', '-').toLowerCase()
}

export function primaryLanguageSubtag(normalizedTag: string): string {
  const [primary] = normalizedTag.split('-')
  return primary ?? ''
}

/**
 * Resolves a locale through the registry using hierarchical BCP-47 lookup:
 * exact tag, then primary language subtag, then the reference locale. Lookups
 * are deliberately forgiving: malformed tags still fall back to `"en"`.
 */
export function resolveVoiceCatalog(locale: string): VoiceLocaleCatalog {
  const tag = normalizeLocaleTag(locale)

  const exact = catalogMap.get(tag)
  if (exact !== undefined) {
    return exact
  }

  const base = primaryLanguageSubtag(tag)
  if (base !== '') {
    const baseCatalog = catalogMap.get(base)
    if (baseCatalog !== undefined) {
      return baseCatalog
    }
  }

  const fallback = catalogMap.get(DEFAULT_FALLBACK_LOCALE)
  if (fallback === undefined) {
    throw new Error(
      `The reference voice locale "${DEFAULT_FALLBACK_LOCALE}" is not registered.`,
    )
  }
  return fallback
}

export function getRegisteredLocales(): string[] {
  return [...catalogMap.keys()]
}

export function getRegisteredVoiceCatalogs(): VoiceLocaleCatalog[] {
  return [...catalogMap.values()]
}

/**
 * Removes a registered locale. The reference locale `"en"` can never be
 * removed because every unresolved lookup depends on it.
 */
export function unregisterVoiceLocale(locale: string): boolean {
  const tag = normalizeLocaleTag(locale)
  if (tag === DEFAULT_FALLBACK_LOCALE) {
    throw new TypeError(
      `The reference voice locale "${DEFAULT_FALLBACK_LOCALE}" cannot be unregistered.`,
    )
  }
  const deleted = catalogMap.delete(tag)
  if (deleted) {
    catalogRevision += 1
  }
  return deleted
}

function assertValidLocaleTag(tag: string): void {
  if (!LOCALE_TAG_PATTERN.test(tag)) {
    throw new TypeError(
      `Invalid voice locale tag ${JSON.stringify(tag)}: expected a BCP-47 tag such as "es-mx".`,
    )
  }
}

function mergeBaseCatalog(tag: string): VoiceLocaleCatalog {
  const language = primaryLanguageSubtag(tag)
  const languageCatalog = language === '' ? undefined : catalogMap.get(language)
  if (languageCatalog !== undefined) {
    return languageCatalog
  }
  return catalogMap.get(DEFAULT_FALLBACK_LOCALE) ?? REFERENCE_CATALOG
}

/**
 * Copies only defined entries from a partial namespace over a complete one so
 * that an explicit `{ key: undefined }` never erases a base translation.
 */
function mergeDefined<K extends string, V>(
  base: Record<K, V>,
  override: Partial<Record<K, V>> | undefined,
): Record<K, V> {
  const merged: Record<K, V> = { ...base }
  if (override === undefined) {
    return merged
  }
  for (const key of Object.keys(override) as K[]) {
    const value = override[key]
    if (value !== undefined) {
      merged[key] = value
    }
  }
  return merged
}

function mergeFormatter(
  base: VoiceFormatterCatalog,
  override: Partial<VoiceFormatterCatalog> | undefined,
): VoiceFormatterCatalog {
  const merged: Record<string, string | boolean> = { ...base }
  if (override !== undefined) {
    for (const key of Object.keys(override) as FormatterKey[]) {
      const value = override[key]
      if (value !== undefined) {
        merged[key] = value
      }
    }
  }
  return merged as unknown as VoiceFormatterCatalog
}

function mergeRouting(
  base: VoiceRoutingCatalog,
  override: PartialVoiceRoutingCatalog | undefined,
): VoiceRoutingCatalog {
  return Object.fromEntries(
    ROUTING_KEYS.map((key) => [
      key,
      override?.[key] !== undefined ? [...override[key]] : [...base[key]],
    ]),
  ) as unknown as VoiceRoutingCatalog
}

function mergeInvocation(
  base: VoiceInvocationCatalog,
  override: PartialVoiceInvocationCatalog | undefined,
): VoiceInvocationCatalog {
  return {
    reservedWords:
      override?.reservedWords !== undefined
        ? [...override.reservedWords]
        : [...base.reservedWords],
    articlesAndPrepositions:
      override?.articlesAndPrepositions !== undefined
        ? [...override.articlesAndPrepositions]
        : [...base.articlesAndPrepositions],
  }
}

function freezeRouting(routing: VoiceRoutingCatalog): VoiceRoutingCatalog {
  const frozen = { ...routing }
  for (const key of ROUTING_KEYS) {
    ;(frozen as unknown as Record<string, string[]>)[key] = Object.freeze([
      ...routing[key],
    ]) as unknown as string[]
  }
  return Object.freeze(frozen)
}

function freezeInvocation(
  invocation: VoiceInvocationCatalog,
): VoiceInvocationCatalog {
  return Object.freeze({
    reservedWords: Object.freeze([...invocation.reservedWords]),
    articlesAndPrepositions: Object.freeze([
      ...invocation.articlesAndPrepositions,
    ]),
  }) as unknown as VoiceInvocationCatalog
}

function deepFreezeCatalog(catalog: VoiceLocaleCatalog): VoiceLocaleCatalog {
  return Object.freeze({
    messages: Object.freeze({ ...catalog.messages }),
    formatter: Object.freeze({ ...catalog.formatter }),
    dialog: Object.freeze({ ...catalog.dialog }),
    routing: freezeRouting(catalog.routing),
    invocation: freezeInvocation(catalog.invocation),
  })
}

/**
 * Registers (or replaces) a locale. Partial catalogs, including partial
 * regional overrides such as `"es-MX"`, are deep-merged over their base
 * language (or the reference locale) and validated for completeness before
 * they are stored as deep-frozen catalogs.
 */
export function registerVoiceLocale(
  locale: string,
  catalog: VoiceLocaleCatalog | PartialVoiceLocaleCatalog,
): VoiceLocaleCatalog {
  const tag = normalizeLocaleTag(locale)
  assertValidLocaleTag(tag)

  const partial = getPartialVoiceLocaleCatalogSchema().parse(catalog)
  const base = mergeBaseCatalog(tag)

  const merged: VoiceLocaleCatalog = {
    messages: mergeDefined(base.messages, partial.messages),
    formatter: mergeFormatter(base.formatter, partial.formatter),
    dialog: mergeDefined(base.dialog, partial.dialog),
    routing: mergeRouting(base.routing, partial.routing),
    invocation: mergeInvocation(base.invocation, partial.invocation),
  }
  const complete = VoiceLocaleCatalogSchema.parse(merged)
  const frozen = deepFreezeCatalog(complete)
  catalogMap.set(tag, frozen)
  catalogRevision += 1
  return frozen
}

export function routingCacheRevision(): number {
  return catalogRevision
}

export function routingForLocale(locale: string): VoiceRoutingCatalog {
  return resolveVoiceCatalog(locale).routing
}

export function invocationForLocale(locale: string): VoiceInvocationCatalog {
  return resolveVoiceCatalog(locale).invocation
}

const BUILTIN_LOCALES: ReadonlyArray<readonly [string, VoiceLocaleCatalog]> = [
  ['en', REFERENCE_CATALOG],
  ['es', deepFreezeCatalog(esJson as unknown as VoiceLocaleCatalog)],
]

for (const [locale, catalog] of BUILTIN_LOCALES) {
  catalogMap.set(locale, catalog)
  catalogRevision += 1
}
