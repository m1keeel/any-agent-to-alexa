# Voice i18n & Multi-Language Catalog Refactor Specification — `any-agent-to-alexa`

**Status:** Implemented (historical refactor; current state in [AGENTS.md](../AGENTS.md))
**Source of Truth:** [AGENTS.md](../AGENTS.md) · [SPEC-phase1.md](./SPEC-phase1.md)  
**Target Scope:** Pre-Phase 2 Refactor (`@any-agent-alexa/core` + `@any-agent-alexa/alexa-skill`)

This specification defines the refactor of the voice language and localization layer so that all spoken responses, voice-formatting prompts/replacements, and Alexa dialog phrases live in extensible per-language JSON catalogs backed by a typed `Map` registry with hierarchical BCP-47 fallback.

---

## 1. Motivation & Current Limitations

Currently, localization is split across three files with hardcoded Spanish/English branching (`isSpanishLocale(locale) ? ES : EN`):

1. **`packages/core/src/voice/messages.ts`:**
   - Contains 32 `MessageKey` strings in hardcoded `EN` and `ES` TypeScript constants.
   - Uses a binary check: `locale.toLowerCase().startsWith("es") ? ES : EN`.
2. **`packages/core/src/voice/voice-formatter.ts`:**
   - Hardcodes 3 localized strings directly inside `VoiceFormatter` methods instead of using the message catalog:
     - `buildPrompt()`: voice-output system instruction (`"Responde para ser leído en voz alta..."` vs. `"Answer as text that will be read aloud..."`).
     - `formatForSpeech()`: code-only fallback (`"He generado un bloque de código..."` vs. `"I generated a code block..."`).
     - `formatForSpeech()`: URL replacement token (`"un enlace"` vs. `"a link"`).
3. **`packages/alexa-skill/src/i18n.ts`:**
   - Maintains a separate hardcoded `ES` / `EN` dictionary (`SpeechStrings`, 16 keys) for conversational turns (`welcome`, `help`, `fallback`, `newConversation`, `goodbye`, etc.) with its own `locale.toLowerCase().startsWith("es") ? ES : EN`.

**Why refactor before Phase 2:**
- Phase 2 introduces new spoken interactions (verbal PIN challenges, policy rejections, live tool-progress narration, `codex` / `hermes` driver error codes).
- Community contributors should be able to add a new language (e.g., `pt.json`, `fr.json`, `de.json`, `it.json`) by copying a single JSON file without editing TypeScript branching logic across multiple packages.

---

## 2. Locked Design Decisions

1. **Single Unified JSON Catalog per Language in `@any-agent-alexa/core`:**
   - All spoken strings live in `packages/core/src/voice/locales/<locale>.json` (initially `en.json` and `es.json`).
   - Each JSON file is organized into three semantic namespaces:
     - `messages`: Core job lifecycle, context switching, policy, and driver error phrases.
     - `formatter`: `VoiceFormatter` prompt instructions and text-replacement tokens (`promptInstruction`, `codeBlockOnly`, `linkLabel`).
     - `dialog`: Session and turn dialog strings (`welcome`, `help`, `fallback`, `goodbye`, `newConversation`, etc.) consumed by `@any-agent-alexa/alexa-skill`.
   - Keeping the catalog in `core` strictly preserves the dependency DAG (`alexa-skill ──▶ core`; `core` has zero dependency on `alexa-skill` or `ask-sdk-*`).
2. **Typed Registry (`Map`) + Runtime Registration API:**
   - Built-in JSON catalogs are loaded into an internal `Map<string, VoiceLocaleCatalog>` keyed by normalized lowercase BCP-47 tag (`"en"`, `"es"`, or regional tags like `"es-mx"`, `"pt-br"`).
   - Public registration helpers (`registerVoiceLocale`, `resolveVoiceCatalog`, `getRegisteredLocales`) allow adding or overriding languages programmatically.
3. **Hierarchical Locale Resolution (`exact -> base language -> fallback "en"`):**
   - Given any locale input (e.g., `"es-MX"`, `"es_ES"`, `"en-GB"`, `"pt-BR"`):
     1. Normalize separator (`_` → `-`), trim, and lowercase (`"es-mx"`).
     2. Look up exact tag in the registry (`"es-mx"`).
     3. If not found, extract primary language subtag (`"es"`) and look up in the registry.
     4. If not found, fall back to the reference catalog (`"en"`).
   - Partial regional overrides (e.g., registering `"es-MX"` with only 2 customized phrases) are deep-merged over their base language (`"es"`) and reference catalog (`"en"`) at registration time so every resolved catalog is guaranteed to be complete.
4. **100% Backward-Compatible Public API:**
   - `message(locale, key, values?)` in `@any-agent-alexa/core` and `stringsForLocale(locale)` in `@any-agent-alexa/alexa-skill` keep their existing signatures so existing callers (`JobManager`, `VoiceFormatter`, Alexa skill handlers, and existing tests) continue working without churn.

---

## 3. Target File Structure

```text
packages/
├── core/
│   ├── tsconfig.json                      # include: ["src/**/*.ts", "src/**/*.json"]
│   └── src/
│       └── voice/
│           ├── index.ts                   # Public exports
│           ├── catalog.ts                 # Schema, types, Map registry, hierarchical resolver
│           ├── messages.ts                # message() & speechLanguage() backed by catalog.ts
│           ├── voice-formatter.ts         # Uses catalog formatter strings (zero hardcoded text)
│           └── locales/
│               ├── en.json                # Reference catalog (English)
│               └── es.json                # Spanish catalog
└── alexa-skill/
    ├── src/
    │   └── i18n.ts                        # Delegates stringsForLocale() to core's voice catalog
    └── test/
        └── i18n.test.ts                   # stringsForLocale coverage (core must not import alexa-skill)
```

---

## 4. JSON Catalog Schema & Structure

Each file in `packages/core/src/voice/locales/<locale>.json` MUST conform to the following structure (validated by Zod via `VoiceLocaleCatalogSchema`):

```json
{
  "messages": {
    "noJob": "You have not asked an agent anything yet.",
    "jobNotFound": "I could not find that task.",
    "working": "The agent is still working on it. Ask me how it is going in a moment.",
    "waitMoment": "The agent is still working. Give me a moment and ask again.",
    "resultPending": "The task has not finished yet. Ask me for the status or the result again shortly.",
    "completedFallback": "The agent finished without a spoken answer. Check the task history.",
    "failed": "The task failed.",
    "cancelled": "The task has been cancelled.",
    "nothingToCancel": "There is no active task to cancel.",
    "cancelDone": "Okay, I cancelled the task.",
    "alreadyRunning": "There is already an active task with this agent. Ask me how it is going.",
    "pendingAck": "The agent is working on it. Ask me how it is going in a moment.",
    "agentNotFound": "I could not find that agent. Check the aliases in your configuration.",
    "workspaceNotFound": "I could not find that project. Check the workspace names in your configuration.",
    "ambiguous": "I found more than one match. Please be more specific.",
    "agentNotSpecified": "Tell me which agent to use, for example: tell Claude to check the tests.",
    "policyConfirmWrite": "This agent is configured for confirm-write, which needs verbal PIN confirmation and is not available in Phase 1.",
    "driverNotFound": "The configured driver is not registered. Run the doctor command.",
    "driverStartFailed": "I could not start the agent.",
    "jobTimeout": "The task took too long and was stopped.",
    "approvalUnsupported": "The agent asked for write approval, which is not available in Phase 1.",
    "opencodeVersionUnsupported": "OpenCode is missing or its version is not supported. Update OpenCode and run the doctor command.",
    "opencodeVersionMismatch": "The OpenCode version configuration does not match the installed binary. Check the version field and run doctor.",
    "opencodeTransportMismatch": "OpenCode 2 requires the ACP transport. Set transport to auto or acp and run doctor.",
    "opencodeBinaryNotFound": "I cannot find the OpenCode binary. Check opencodeBinary and run the doctor command.",
    "opencodeHttpAuthFailed": "OpenCode rejected the HTTP credentials. Check the auth settings for that agent.",
    "opencodeProviderLimit": "OpenCode reached a provider limit. Retry later and check your plan or credits.",
    "opencodeFreeModelRefused": "OpenCode refused the free model because it may train on your data. Configure a paid model in opencode.json.",
    "genericError": "Something went wrong while talking to the agent.",
    "contextSwitched": "Okay, I will use {agent} from now on.",
    "contextSwitchedWorkspace": "Okay, I will use {agent} in {workspace} from now on.",
    "emptyAgentResponse": "The agent did not return any answer."
  },
  "formatter": {
    "promptInstruction": "Answer as text that will be read aloud by a speaker: use one to three short sentences of natural prose, with no markdown, no code blocks, no full URLs and no long file paths. Lead with the conclusion. If the user asks for technical detail, summarize it briefly in words.",
    "codeBlockOnly": "I generated a code block. Check it in the task history.",
    "linkLabel": "a link"
  },
  "dialog": {
    "welcome": "Hi, I am your agent bridge. You can say: tell Claude to check the tests, or ask what the status is.",
    "welcomeReprompt": "Say: tell Claude to check the tests.",
    "askEmpty": "I did not catch the request. Tell me what to ask the agent.",
    "askEmptyReprompt": "For example: ask Claude to list the open pull requests.",
    "switchEmpty": "Tell me which agent or project to switch to.",
    "switchEmptyReprompt": "For example: switch to Claude, or use the backend project.",
    "newConversation": "I started a new conversation and forgot the previous task. What would you like to ask?",
    "help": "You can say: tell Claude to check the tests, ask OpenCode how it is going, switch to Claude, start a new conversation, what is the status, read me the result, or cancel the task.",
    "helpReprompt": "Try: tell Claude to check the tests.",
    "goodbye": "Goodbye.",
    "fallback": "I did not understand. Start with phrases like: tell Claude to, or ask OpenCode.",
    "fallbackReprompt": "For example: tell Claude to check the tests.",
    "confirmPinStub": "Verbal PIN confirmation arrives in Phase 2. In Phase 1, write-capable agents are blocked.",
    "genericError": "Sorry, something went wrong while processing the request.",
    "unauthorized": "You are not authorized to use this skill.",
    "statusNoJob": "There is no task yet."
  }
}
```

*(Note: in `en.json`, `switchEmptyReprompt` remains `"For example: switch to Claude, or use the backend project."` matching existing strings byte-for-byte.)*

---

## 5. TypeScript Contracts & Catalog Engine (`packages/core/src/voice/catalog.ts`)

### 5.1 Types

```ts
export type MessageKey = keyof typeof enCatalog.messages;
export type FormatterKey = keyof typeof enCatalog.formatter;
export type DialogKey = keyof typeof enCatalog.dialog;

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
```

### 5.2 Locale Normalization & Resolution Algorithm

```ts
export const DEFAULT_FALLBACK_LOCALE = "en";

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
```

**Lookup sequence in `resolveVoiceCatalog(locale: string): VoiceLocaleCatalog`:**
1. `const tag = normalizeLocaleTag(locale)`
2. If `catalogMap.has(tag)` → return `catalogMap.get(tag)!`
3. `const base = primaryLanguageSubtag(tag)`
4. If `base !== "" && catalogMap.has(base)` → return `catalogMap.get(base)!`
5. Return `catalogMap.get(DEFAULT_FALLBACK_LOCALE)!` (`en.json`).

### 5.3 Registration & Partial Override Merging

```ts
export function registerVoiceLocale(
  locale: string,
  catalog: VoiceLocaleCatalog | PartialVoiceLocaleCatalog
): VoiceLocaleCatalog;

export function getRegisteredLocales(): string[];
```

When `registerVoiceLocale("es-MX", partialCatalog)` is called:
1. Normalize `"es-MX"` → `"es-mx"`.
2. Resolve the base catalog: if `"es"` is registered in `catalogMap`, use `"es"` as base; otherwise use `"en"`.
3. Deep-merge `{ messages, formatter, dialog }` over the base catalog and validate with `VoiceLocaleCatalogSchema`.
4. Store the resulting complete `VoiceLocaleCatalog` under `"es-mx"` in `catalogMap`.

---

## 6. Refactoring Existing Modules

### 6.1 `packages/core/src/voice/messages.ts`
- `message(locale: string, key: MessageKey, values: Record<string, string> = {}): string`:
  - Calls `resolveVoiceCatalog(locale).messages[key]` and performs `{placeholder}` replacement.
- `formatterText(locale: string, key: FormatterKey): string`:
  - Calls `resolveVoiceCatalog(locale).formatter[key]`.
- `dialogStrings(locale: string): VoiceDialogCatalog`:
  - Calls `resolveVoiceCatalog(locale).dialog`.
- `isSpanishLocale(locale: string): boolean`:
  - Preserved as a deprecated/compatibility helper (`primaryLanguageSubtag(normalizeLocaleTag(locale)) === "es"`) in case external code imports it, but **no longer used internally** to branch between languages.

### 6.2 `packages/core/src/voice/voice-formatter.ts`
- Remove `isSpanishLocale` import and all ternary `spanish ? ... : ...` checks.
- `buildPrompt(userPrompt: string, locale: string)`:
  - Reads `const instruction = formatterText(locale, "promptInstruction");`
  - Returns `${instruction}\n\n${userPrompt}`.
- `formatForSpeech(rawText: string, preFormattedSummary?: string, locale = "es-ES")`:
  - Code-block-only fallback: `return formatterText(locale, "codeBlockOnly");`
  - URL replacement: `const linkLabel = formatterText(locale, "linkLabel");`
  - Empty response fallback: `return message(locale, "emptyAgentResponse");`

### 6.3 `packages/alexa-skill/src/i18n.ts`
- Replace hardcoded `ES` and `EN` objects with delegation to `@any-agent-alexa/core`:
  ```ts
  import { dialogStrings, type VoiceDialogCatalog } from "@any-agent-alexa/core";

  export type SpeechStrings = VoiceDialogCatalog;

  export function stringsForLocale(locale: string): SpeechStrings {
    return dialogStrings(locale);
  }
  ```

### 6.4 Build & Packaging (`packages/core/tsconfig.json`)
- Update `"include": ["src/**/*.ts", "src/**/*.json"]`.
- Import JSON files in `packages/core/src/voice/catalog.ts` using standard ESM JSON import attributes:
  ```ts
  import enJson from "./locales/en.json" with { type: "json" };
  import esJson from "./locales/es.json" with { type: "json" };
  ```
- Under `module: "NodeNext"` + `resolveJsonModule: true` (already configured in `tsconfig.base.json`), `tsc -b` validates the JSON imports at compile time and copies `src/voice/locales/*.json` into `dist/voice/locales/*.json`.

---

## 7. Community Contribution Workflow (Adding a New Language)

To add a new language (for example, Portuguese `pt` or French `fr`):

1. Copy `packages/core/src/voice/locales/en.json` to `packages/core/src/voice/locales/<lang>.json` (e.g., `pt.json`).
2. Translate all string values while preserving any `{agent}` or `{workspace}` placeholders.
3. Import and register `<lang>.json` in `packages/core/src/voice/catalog.ts` inside `BUILTIN_LOCALES`.
4. Run `pnpm test` — the catalog integrity test suite automatically validates schema completeness and placeholder parity against `en.json`.

---

## 8. Test & Verification Plan

Add unit tests in `packages/core/test/voice.test.ts` (catalog, resolution, registration and hardening) and `packages/alexa-skill/test/i18n.test.ts` (`stringsForLocale`; `core` must not import `alexa-skill`, preserving the dependency DAG) covering:

1. **Built-in Catalog Parity & Schema Validation:**
   - Every locale in `getRegisteredLocales()` passes `VoiceLocaleCatalogSchema`.
   - Every key in `messages`, `formatter`, and `dialog` has identical `{placeholder}` tokens to `en.json`.
2. **Hierarchical Locale Resolution:**
   - Exact match (`"es-ES"`, `"en-US"`).
   - Base language match (`"es-AR"` → `"es"`, `"en-GB"` → `"en"`, `"es_MX"` → `"es"`).
   - Unknown language fallback (`"ja-JP"` → `"en"`, `""` → `"en"`).
3. **Runtime Extensibility (`registerVoiceLocale`):**
   - Registering a new language (e.g., `"pt"`) makes `message("pt-BR", ...)` and `VoiceFormatter.buildPrompt(..., "pt-BR")` return the Portuguese strings; `stringsForLocale("pt-BR")` is covered in `packages/alexa-skill/test/i18n.test.ts`.
   - Registering a partial regional override (e.g., `"es-MX"` overriding only `messages.cancelDone`) returns the override for `"es-MX"`, falls back to `"es"` for all other keys, and leaves `"es-ES"` untouched.
4. **Regression Parity:**
   - All pre-existing tests across `core`, `drivers`, `alexa-skill`, `bridge-server`, and `cli` still pass unchanged; the full suite currently runs `22` test files and `356` tests.
