import { dialogStrings, type VoiceDialogCatalog } from "@any-agent-alexa/core";

/**
 * Dialog strings consumed by the Alexa skill handlers. Kept as an alias so
 * existing callers keep working; the catalog itself lives in
 * `@any-agent-alexa/core` so every language has a single source of truth.
 */
export type SpeechStrings = VoiceDialogCatalog;

export function stringsForLocale(locale: string): SpeechStrings {
  return dialogStrings(locale);
}
