import { z } from "zod";
import enJson from "./locales/en.json" with { type: "json" };
import esJson from "./locales/es.json" with { type: "json" };

/**
 * Voice catalog types are derived from the English reference catalog so that
 * key changes in `locales/en.json` flow into every consumer's types. The test
 * suite enforces key and placeholder parity for the other catalogs.
 */
export type MessageKey = keyof typeof enJson.messages;
export type FormatterKey = keyof typeof enJson.formatter;
export type DialogKey = keyof typeof enJson.dialog;

export type VoiceMessagesCatalog = Record<MessageKey, string>;
export type VoiceFormatterCatalog = Record<FormatterKey, string>;
export type VoiceDialogCatalog = Record<DialogKey, string>;

export interface VoiceLocaleCatalog {
  messages: VoiceMessagesCatalog;
  formatter: VoiceFormatterCatalog;
  dialog: VoiceDialogCatalog;
}

export interface PartialVoiceLocaleCatalog {
  messages?: Partial<VoiceMessagesCatalog>;
  formatter?: Partial<VoiceFormatterCatalog>;
  dialog?: Partial<VoiceDialogCatalog>;
}

/** The reference locale every unresolved lookup falls back to. */
export const DEFAULT_FALLBACK_LOCALE = "en";

/**
 * Conservative BCP-47 shape accepted by `registerVoiceLocale`: a 2–3 letter
 * primary language subtag followed by optional 2–8 character subtags.
 */
const LOCALE_TAG_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

const MESSAGE_KEYS = Object.keys(enJson.messages) as MessageKey[];
const FORMATTER_KEYS = Object.keys(enJson.formatter) as FormatterKey[];
const DIALOG_KEYS = Object.keys(enJson.dialog) as DialogKey[];

type CompleteShape<K extends string> = { [P in K]: z.ZodString };
type PartialShape<K extends string> = { [P in K]: z.ZodOptional<z.ZodString> };

function completeShape<K extends string>(keys: readonly K[]): CompleteShape<K> {
  return Object.fromEntries(
    keys.map((key) => [key, z.string().min(1)])
  ) as CompleteShape<K>;
}

function partialShape<K extends string>(keys: readonly K[]): PartialShape<K> {
  return Object.fromEntries(
    keys.map((key) => [key, z.string().min(1).optional()])
  ) as PartialShape<K>;
}

const PartialMessagesCatalogSchema = z
  .object(partialShape(MESSAGE_KEYS))
  .strict() as unknown as z.ZodType<Partial<VoiceMessagesCatalog>>;
const PartialFormatterCatalogSchema = z
  .object(partialShape(FORMATTER_KEYS))
  .strict() as unknown as z.ZodType<Partial<VoiceFormatterCatalog>>;
const PartialDialogCatalogSchema = z
  .object(partialShape(DIALOG_KEYS))
  .strict() as unknown as z.ZodType<Partial<VoiceDialogCatalog>>;

/**
 * Validates that a catalog contains every key of the reference catalog
 * (completeness), no unknown keys (typo protection) and no empty strings
 * (untranslated placeholders).
 */
export const VoiceLocaleCatalogSchema = z
  .object({
    messages: z
      .object(completeShape(MESSAGE_KEYS))
      .strict() as unknown as z.ZodType<VoiceMessagesCatalog>,
    formatter: z
      .object(completeShape(FORMATTER_KEYS))
      .strict() as unknown as z.ZodType<VoiceFormatterCatalog>,
    dialog: z
      .object(completeShape(DIALOG_KEYS))
      .strict() as unknown as z.ZodType<VoiceDialogCatalog>,
  })
  .strict() as unknown as z.ZodType<VoiceLocaleCatalog>;

/**
 * Validated English reference catalog. It is the merge base while `en` itself
 * is bootstrapping and can never be mutated because it is never exposed.
 */
const REFERENCE_CATALOG: VoiceLocaleCatalog = VoiceLocaleCatalogSchema.parse(enJson);

const PartialVoiceLocaleCatalogSchema = z
  .object({
    messages: PartialMessagesCatalogSchema.optional(),
    formatter: PartialFormatterCatalogSchema.optional(),
    dialog: PartialDialogCatalogSchema.optional(),
  })
  .strict() as unknown as z.ZodType<PartialVoiceLocaleCatalog>;

const catalogMap = new Map<string, VoiceLocaleCatalog>();

/**
 * Normalizes a locale tag (e.g. "es_MX" -> "es-mx", "EN-US" -> "en-us").
 */
export function normalizeLocaleTag(locale: string): string {
  return locale.trim().replaceAll("_", "-").toLowerCase();
}

/**
 * Extracts the primary language subtag (e.g. "es-mx" -> "es").
 */
export function primaryLanguageSubtag(normalizedTag: string): string {
  const [primary] = normalizedTag.split("-");
  return primary ?? "";
}

/**
 * Resolves a locale through the registry using hierarchical BCP-47 lookup:
 * exact tag, then primary language subtag, then the reference locale. Lookups
 * are deliberately forgiving: malformed tags still fall back to `"en"`.
 */
export function resolveVoiceCatalog(locale: string): VoiceLocaleCatalog {
  const tag = normalizeLocaleTag(locale);

  const exact = catalogMap.get(tag);
  if (exact !== undefined) {
    return exact;
  }

  const base = primaryLanguageSubtag(tag);
  if (base !== "") {
    const baseCatalog = catalogMap.get(base);
    if (baseCatalog !== undefined) {
      return baseCatalog;
    }
  }

  const fallback = catalogMap.get(DEFAULT_FALLBACK_LOCALE);
  if (fallback === undefined) {
    throw new Error(
      `The reference voice locale "${DEFAULT_FALLBACK_LOCALE}" is not registered.`
    );
  }
  return fallback;
}

/**
 * Lists registered locale tags in registration order. Built-ins register as
 * "en" then "es"; programmatic registrations are appended.
 */
export function getRegisteredLocales(): string[] {
  return [...catalogMap.keys()];
}

/**
 * Removes a registered locale from the in-memory registry. Returns whether the
 * tag existed. The reference locale `"en"` can never be removed because every
 * unresolved lookup depends on it.
 */
export function unregisterVoiceLocale(locale: string): boolean {
  const tag = normalizeLocaleTag(locale);
  if (tag === DEFAULT_FALLBACK_LOCALE) {
    throw new TypeError(
      `The reference voice locale "${DEFAULT_FALLBACK_LOCALE}" cannot be unregistered.`
    );
  }
  return catalogMap.delete(tag);
}

function assertValidLocaleTag(tag: string): void {
  if (!LOCALE_TAG_PATTERN.test(tag)) {
    throw new TypeError(
      `Invalid voice locale tag ${JSON.stringify(tag)}: expected a BCP-47 tag such as "es-mx".`
    );
  }
}

function mergeBaseCatalog(tag: string): VoiceLocaleCatalog {
  const language = primaryLanguageSubtag(tag);
  const languageCatalog = language === "" ? undefined : catalogMap.get(language);
  if (languageCatalog !== undefined) {
    return languageCatalog;
  }
  return catalogMap.get(DEFAULT_FALLBACK_LOCALE) ?? REFERENCE_CATALOG;
}

/**
 * Copies only defined entries from a partial namespace over a complete one so
 * that an explicit `{ key: undefined }` never erases a base translation.
 */
function mergeDefined<K extends string>(
  base: Record<K, string>,
  override: Partial<Record<K, string>> | undefined
): Record<K, string> {
  const merged: Record<K, string> = { ...base };
  if (override === undefined) {
    return merged;
  }
  for (const key of Object.keys(override) as K[]) {
    const value = override[key];
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Registers (or replaces) a locale. Partial catalogs, including partial
 * regional overrides such as `"es-MX"`, are deep-merged over their base
 * language (or the reference locale) and validated for completeness before
 * they are stored as deep-frozen catalogs.
 */
export function registerVoiceLocale(
  locale: string,
  catalog: VoiceLocaleCatalog | PartialVoiceLocaleCatalog
): VoiceLocaleCatalog {
  const tag = normalizeLocaleTag(locale);
  assertValidLocaleTag(tag);

  const partial = PartialVoiceLocaleCatalogSchema.parse(catalog);
  const base = mergeBaseCatalog(tag);

  const merged: VoiceLocaleCatalog = {
    messages: mergeDefined(base.messages, partial.messages),
    formatter: mergeDefined(base.formatter, partial.formatter),
    dialog: mergeDefined(base.dialog, partial.dialog),
  };
  const complete = VoiceLocaleCatalogSchema.parse(merged);
  const frozen: VoiceLocaleCatalog = Object.freeze({
    messages: Object.freeze({ ...complete.messages }),
    formatter: Object.freeze({ ...complete.formatter }),
    dialog: Object.freeze({ ...complete.dialog }),
  });
  catalogMap.set(tag, frozen);
  return frozen;
}

const BUILTIN_LOCALES: ReadonlyArray<readonly [string, VoiceLocaleCatalog]> = [
  ["en", enJson],
  ["es", esJson],
];

for (const [locale, catalog] of BUILTIN_LOCALES) {
  registerVoiceLocale(locale, catalog);
}
