import { dialogStrings, type VoiceDialogCatalog } from '@any-agent-alexa/core'

/** Alias for the core dialog catalog, which is the single source of truth. */
export type SpeechStrings = VoiceDialogCatalog

export function stringsForLocale(locale: string): SpeechStrings {
  return dialogStrings(locale)
}
