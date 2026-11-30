export {
  VoiceFormatter,
  type VoiceFormatterOptions,
} from "./voice-formatter.js";
export {
  DEFAULT_FALLBACK_LOCALE,
  VoiceLocaleCatalogSchema,
  getRegisteredLocales,
  normalizeLocaleTag,
  primaryLanguageSubtag,
  registerVoiceLocale,
  resolveVoiceCatalog,
  unregisterVoiceLocale,
  type DialogKey,
  type FormatterKey,
  type MessageKey,
  type PartialVoiceLocaleCatalog,
  type VoiceDialogCatalog,
  type VoiceFormatterCatalog,
  type VoiceLocaleCatalog,
  type VoiceMessagesCatalog,
} from "./catalog.js";
export {
  dialogStrings,
  formatterText,
  isSpanishLocale,
  message,
  speechLanguage,
} from "./messages.js";
