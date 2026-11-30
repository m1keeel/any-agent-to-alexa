import type { SupportedLocale } from "../contracts/index.js";
import {
  normalizeLocaleTag,
  primaryLanguageSubtag,
  resolveVoiceCatalog,
  type FormatterKey,
  type MessageKey,
  type VoiceDialogCatalog,
} from "./catalog.js";

export type { MessageKey } from "./catalog.js";

/**
 * Returns the spoken message for `key`, replacing `{placeholder}` tokens with
 * the supplied values in a single pass. Replacement values are inserted
 * verbatim, so `$&` and similar patterns stay literal and a value can never be
 * substituted by a later placeholder.
 */
export function message(
  locale: string,
  key: MessageKey,
  values: Record<string, string> = {}
): string {
  const template = resolveVoiceCatalog(locale).messages[key];
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? (values[name] ?? match) : match
  );
}

/**
 * Returns a `VoiceFormatter` instruction or replacement token from the
 * resolved voice locale catalog.
 */
export function formatterText(locale: string, key: FormatterKey): string {
  return resolveVoiceCatalog(locale).formatter[key];
}

/**
 * Returns the complete Alexa dialog catalog for the requested locale.
 */
export function dialogStrings(locale: string): VoiceDialogCatalog {
  return resolveVoiceCatalog(locale).dialog;
}

/**
 * @deprecated Kept for backward compatibility. Language branching now lives
 * in `resolveVoiceCatalog`; use it instead of testing locale prefixes.
 */
export function isSpanishLocale(locale: string): boolean {
  return primaryLanguageSubtag(normalizeLocaleTag(locale)) === "es";
}

/**
 * Maps any locale to one of the speech languages supported by the Alexa
 * skill. This only selects the Polly voice language; spoken text is resolved
 * separately through the catalog.
 */
export function speechLanguage(locale: string): SupportedLocale {
  const normalized = normalizeLocaleTag(locale);
  if (normalized === "es-mx") {
    return "es-MX";
  }
  if (normalized === "es-us") {
    return "es-US";
  }
  if (normalized === "es-es") {
    return "es-ES";
  }
  if (normalized === "en-us") {
    return "en-US";
  }
  return primaryLanguageSubtag(normalized) === "es" ? "es-ES" : "en-US";
}
