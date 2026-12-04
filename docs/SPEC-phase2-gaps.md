# Phase 2 Gaps Engineering Specification (Issues #10, #11, #12, #13, #14, #15)

**Status:** Implemented (historical gaps baseline for #10–#15; current state in [AGENTS.md](../AGENTS.md))
**Source of Truth:** [AGENTS.md](../AGENTS.md) · [SPEC-phase1.md](./SPEC-phase1.md) · [SPEC-phase2.md](./SPEC-phase2.md)  
**Target Issues:** [#10](https://github.com/Migueaali12/any-agent-to-alexa/issues/10), [#11](https://github.com/Migueaali12/any-agent-to-alexa/issues/11), [#12](https://github.com/Migueaali12/any-agent-to-alexa/issues/12), [#13](https://github.com/Migueaali12/any-agent-to-alexa/issues/13), [#14](https://github.com/Migueaali12/any-agent-to-alexa/issues/14), [#15](https://github.com/Migueaali12/any-agent-to-alexa/issues/15)

This document defines the exact contracts, algorithms, Alexa interaction model updates, ACP driver improvements, security guardrails, CLI changes, and offline test requirements to resolve the six post-Phase-2 real-device gaps discovered during physical Echo testing.

---

## 1. Locked Architectural Decisions

All baseline invariants from `AGENTS.md`, `docs/SPEC-phase1.md`, and `docs/SPEC-phase2.md` remain in force (strict package DAG, zero new runtime npm dependencies, `shell: false` on all subprocess spawns, fail-closed authentication and authorization). In addition, the following decisions are locked for this batch:

1. **First-Class `es-US` Locale Support (Issue #10):**
   - `"es-US"` (Spanish — United States) is added as a first-class supported locale across `SupportedLocale`, `SupportedLocaleSchema`, `speechLanguage()`, `any-agent-alexa init --locale es-US`, `packages/alexa-skill/skill-package/skill.json`, and `packages/alexa-skill/skill-package/interactionModels/custom/es-US.json`.
   - `resolveVoiceCatalog("es-US")` continues to resolve automatically to the `"es"` catalog via hierarchical BCP-47 fallback (`es-US` → `es` → `en`).
   - `speechLanguage("es-US")` returns `"es-US"`.

2. **Open Context Switching via `target: AMAZON.SearchQuery` (Issue #11):**
   - Closed custom slot types `AGENT_NAME` and `PROJECT_NAME` on `SwitchContextIntent` prevent Alexa from matching user-defined workspace and agent aliases in `config.json`.
   - `SwitchContextIntent` in all four interaction models (`es-ES`, `es-MX`, `es-US`, `en-US`) is updated to declare a single slot: `{ "name": "target", "type": "AMAZON.SearchQuery" }` wrapped in explicit carrier phrases (satisfying Alexa's rule that `AMAZON.SearchQuery` must be the sole slot in an intent and must have a non-empty carrier phrase).
   - `SwitchContextInput` in `@any-agent-alexa/core` adds an optional `targetHint?: string` field while preserving `agentHint?: string` and `workspaceHint?: string` for backward compatibility.
   - When `targetHint` is provided (and neither `agentHint` nor `workspaceHint` is explicitly set), the bridge parses optional leading qualifiers (`proyecto`/`project`/`workspace`/`repo`/`repositorio` vs `agente`/`agent`) and resolves against configured agents and workspaces using `matchSpokenEntity`.

3. **OpenCode 2.x ACP Tool Progress Extraction & Per-`toolCallId` State Tracking (Issue #12):**
   - In `AcpDriver`, `session/update` notifications of type `tool_call` and `tool_call_update` in OpenCode 2.4.x may carry tool metadata at the top level (`update.name`, `update.title`, `update.kind`, `update.rawInput`, `update.locations`) or nested inside `update.toolCall`, and subsequent `tool_call_update` status transitions (`in_progress`, `completed`) for the same `toolCallId` frequently omit `title`/`kind`/`name`.
   - `AcpDriver` MUST maintain a per-run `Map<string, AcpToolCallState>` keyed by `toolCallId` to merge metadata across updates for the same tool call.
   - `AcpDriver` MUST NOT emit a redundant `"Running tool"` progress event (nor inflate `tool_call_count`) when a `tool_call_update` transitions to `"completed"`/`"failed"` or carries no new descriptive metadata.

4. **Contextual `LaunchRequest`, Default `sessions.resetOnLaunch = false`, and One-Shot Utterances (Issue #13):**
   - `SessionsConfigSchema` changes the default of `sessions.resetOnLaunch` from `true` to `false` so re-opening the skill after Alexa's 8-second window closes preserves active agent conversations by default (explicit resets remain available via `NewConversationIntent` or `sessions.ttlMs`).
   - Even when `sessions.resetOnLaunch` is explicitly configured as `true`, `JobManager.startConversation(userId)` MUST NOT clear sessions if the user currently has a non-terminal job (`queued`, `running`, or `needs_approval`).
   - `LaunchRequest` becomes contextual: if the user's latest job is currently `queued`, `running`, or `needs_approval`, `LaunchRequest` immediately speaks that job's live status or PIN challenge (via `gateway.getStatus(userId, locale)`) instead of the generic welcome greeting.
   - `StatusIntent` and `ResultIntent` in all four interaction models gain additional natural utterances optimized for one-shot invocations (*"Alexa, pregúntale a mi agente cómo va"*, *"Alexa, pide a mi agente el resultado"*).

5. **OpenCode 2.x Pre-Flight PIN Sufficiency, `doctor` Warning & Fail-Closed `read-only` Enforcement (Issue #14):**
   - For `securityMode: "confirm-write"`, **a single pre-flight verbal PIN per turn is the canonical and sufficient gate for OpenCode 2.x**. Prompting for a verbal PIN on every individual `write`/`shell` tool call inside a multi-step coding turn degrades voice UX.
   - When an enabled `opencode` agent resolves to OpenCode 2.x (`transport: "acp"`) and has `driverConfig.requireMidRunPin === true`, `any-agent-alexa doctor` emits a `warn` status on `driver:<agentId>` explaining that OpenCode 2.x ACP does not emit `session/request_permission` by default and that write turns are protected by the pre-flight PIN.
   - **Fail-Closed `read-only` Guardrail in `AcpDriver`:** Because OpenCode 2.x does not emit `session/request_permission` before executing write/shell tools, `AcpDriver` MUST inspect incoming `tool_call` and `tool_call_update` events when `input.securityMode === "read-only"`. If a tool call is classified as write/execute (`kind` in `["edit", "write", "delete", "move", "execute"]` or normalized tool name in `["write", "edit", "patch", "multi_edit", "apply_diff", "delete", "remove", "move", "rename", "shell", "bash", "sh", "zsh", "cmd", "terminal", "exec", "run_command"]`), `AcpDriver` immediately terminates the subprocess and emits `{ type: "needs_approval", approvalId, summary }` so `JobManager` fails closed with `READ_ONLY_WRITE_DENIED`.

6. **Strict 4-Digit Verbal PIN Across Backend, CLI, and Voice (Issue #15):**
   - Verbal PINs are standardized to **exactly 4 ASCII digits** (`PIN_FORMAT_REGEX = /^\d{4}$/`) across `@any-agent-alexa/core` (`hashPin`, `verifyPin`) and `@any-agent-alexa/cli` (`set-pin`, `init --pin`), matching Alexa's `AMAZON.FOUR_DIGIT_NUMBER` slot type and the spoken four-digit prompts in `en.json` and `es.json`.

---

## 2. Package-by-Package Specification

### 2.1 `@any-agent-alexa/core`

#### 2.1.1 Locale Contracts & Speech Language (`packages/core/src/contracts/index.ts`, `packages/core/src/config/index.ts`, `packages/core/src/voice/messages.ts`)

1. In `packages/core/src/contracts/index.ts`:
   ```ts
   export type SupportedLocale = "es-ES" | "es-MX" | "es-US" | "en-US";
   ```
2. In `packages/core/src/config/index.ts`:
   ```ts
   export const SupportedLocaleSchema = z.enum(["es-ES", "es-MX", "es-US", "en-US"]);
   ```
3. In `packages/core/src/voice/messages.ts`:
   ```ts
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
   ```

#### 2.1.2 4-Digit PIN Validation (`packages/core/src/policy/index.ts`)

1. Update `PIN_FORMAT_REGEX` and error message in `packages/core/src/policy/index.ts`:
   ```ts
   /** Verbal PINs are exactly 4 ASCII digits (matching AMAZON.FOUR_DIGIT_NUMBER). */
   export const PIN_FORMAT_REGEX = /^\d{4}$/;
   ```
   In `hashPin()`:
   ```ts
   if (!PIN_FORMAT_REGEX.test(normalized)) {
     throw new PolicyError("PIN_INVALID_FORMAT", "PIN must be exactly 4 digits");
   }
   ```

#### 2.1.3 Default `sessions.resetOnLaunch = false` (`packages/core/src/config/index.ts`)

1. In `SessionsConfigSchema` (`packages/core/src/config/index.ts`):
   ```ts
   export const SessionsConfigSchema = z.object({
     /**
      * Clears the user's stored agent sessions on `LaunchRequest` when no active
      * job is in flight. Defaults to `false` so re-opening the skill continues
      * the current conversation unless `NewConversationIntent` is invoked.
      */
     resetOnLaunch: z.boolean().default(false),
     /**
      * Maximum inactivity for a stored agent session, in milliseconds.
      * `0` disables expiry. Checked lazily when a job resolves its session.
      */
     ttlMs: z.number().int().min(0).max(SESSIONS_TTL_MAX_MS).default(0),
   });
   ```

#### 2.1.4 Flexible Context Switching with `targetHint` (`packages/core/src/contracts/index.ts`, `packages/core/src/router/index.ts`, `packages/core/src/jobs/index.ts`)

1. In `packages/core/src/contracts/index.ts`, update `SwitchContextInput`:
   ```ts
   export interface SwitchContextInput {
     userId: string;
     locale: string;
     agentHint?: string;
     workspaceHint?: string;
     /**
      * Free-form target captured by `SwitchContextIntent`'s single
      * `AMAZON.SearchQuery` slot (e.g., "Claude", "proyecto backend", "lab",
      * "Claude en lab").
      */
     targetHint?: string;
   }
   ```
2. In `packages/core/src/router/index.ts`, add a target parser and resolution method on `AgentWorkspaceResolver`:
   - Extend `ResolveRouterInput`:
     ```ts
     export interface ResolveRouterInput {
       userId: string;
       agentHint?: string;
       workspaceHint?: string;
       targetHint?: string;
     }
     ```
   - **Target Parsing & Resolution Algorithm (`resolveTargetHint(targetHint, context)`):**
     When `input.agentHint === undefined && input.workspaceHint === undefined && normalizedHint(input.targetHint) !== undefined`:
     1. Normalize leading filler noise from `targetHint` (`a`, `al`, `to`, `the`, `el`, `la`, `con`, `en`, `on`, `in`).
     2. **Compound `<agent> en/in/on <workspace>` pattern:** If the cleaned string contains `/(?:^|\s)(?:en el proyecto|en proyecto|en el workspace|en|in project|in the project|in workspace|in|on project|on)\s+(.+)$/iu` where the left side is non-empty and the right side is non-empty:
        - Try resolving the left side as `agentHint` and the right side as `workspaceHint` (stripping leading `el proyecto`/`project`/`workspace` from the right side if present). If both resolve unambiguously, use both.
     3. **Explicit Workspace Prefix:** If the cleaned string starts with a workspace qualifier (`^(?:(?:el|al|the)\s+)?(?:proyecto|project|workspace|repositorio|repo)\s+(.+)$/iu`), strip the qualifier and resolve the remainder strictly as `workspaceHint` (returning `WORKSPACE_NOT_FOUND` or `AMBIGUOUS_MATCH` if it fails).
     4. **Explicit Agent Prefix:** If the cleaned string starts with an agent qualifier (`^(?:(?:el|al|the)\s+)?(?:agente|agent)\s+(.+)$/iu`), strip the qualifier and resolve the remainder strictly as `agentHint` (returning `AGENT_NOT_FOUND` or `AMBIGUOUS_MATCH` if it fails).
     5. **Unqualified Target (`"claude"`, `"lab"`, `"remoto"`):**
        - Evaluate `agentMatch = matchSpokenEntity(this.enabledAgentEntities(), cleaned)` and `workspaceMatch = matchSpokenEntity(this.workspaceEntities(), cleaned)`.
        - Prefer an **exact/compact match** over a fuzzy match:
          - Define a helper `isExactOrCompactEntityMatch(entities, hint)` that checks whether `normalizeSpokenTerm(hint)` or its compact form equals any entity's `id`, `displayName`, or `aliases`.
          - If `agentExact` is true and `workspaceExact` is false → treat as `agentHint: cleaned`.
          - If `workspaceExact` is true and `agentExact` is false → treat as `workspaceHint: cleaned`.
          - If both `agentExact` and `workspaceExact` are true → return `{ ok: false, errorCode: "AMBIGUOUS_MATCH" }`.
        - If neither is an exact/compact match:
          - If `agentMatch.ok` and `!workspaceMatch.ok` (and `workspaceMatch.errorCode !== "AMBIGUOUS_MATCH"`) → treat as `agentHint: cleaned`.
          - If `workspaceMatch.ok` and `!agentMatch.ok` (and `agentMatch.errorCode !== "AMBIGUOUS_MATCH"`) → treat as `workspaceHint: cleaned`.
          - If both `agentMatch.ok` and `workspaceMatch.ok`, or either returned `AMBIGUOUS_MATCH` → return `{ ok: false, errorCode: "AMBIGUOUS_MATCH" }`.
          - If neither matched → return `{ ok: false, errorCode: this.workspaceEntities().length > 0 ? "AGENT_NOT_FOUND" : "AGENT_NOT_FOUND" }` (specifically `"AGENT_NOT_FOUND"`).
3. In `packages/core/src/jobs/index.ts`, update `JobManager.switchContext(input)` to forward `input.targetHint` into `this.resolver.resolveAndPersist(...)`.

#### 2.1.5 Contextual `startConversation()` Protection (`packages/core/src/jobs/index.ts`)

1. Update `JobManager.startConversation(userId)`:
   ```ts
   async startConversation(userId: string): Promise<ConversationResetResult> {
     if (!this.config.sessions.resetOnLaunch) {
       return { sessionsCleared: 0, lastJobCleared: false };
     }
     // Never wipe agent sessions while a job is actively running or waiting for
     // PIN confirmation on behalf of this user.
     const activeJob = this.store.findLatestActiveJob(userId);
     if (activeJob !== null) {
       return { sessionsCleared: 0, lastJobCleared: false };
     }
     const pendingApproval = this.store.findLatestPendingApprovalForUser(userId);
     if (pendingApproval !== null) {
       return { sessionsCleared: 0, lastJobCleared: false };
     }
     return {
       sessionsCleared: this.store.clearSessionsForUser(userId),
       lastJobCleared: false,
     };
   }
   ```

---

### 2.2 `@any-agent-alexa/drivers`

#### 2.2.1 OpenCode 2.x ACP Tool Call Extraction & Per-`toolCallId` Tracking (`packages/drivers/src/acp/index.ts`)

1. **Multi-Shape Tool Metadata Extractor (`extractAcpToolCallInfo(update)`):**
   In `packages/drivers/src/acp/index.ts`, inspect both `update` and `asRecord(update["toolCall"])` (nested object fallback):
   - **`toolCallId`:** First non-empty string among `update.toolCallId`, `update.id`, `nested?.toolCallId`, `nested?.id`.
   - **`status`:** First non-empty string among `update.status`, `nested?.status` (e.g. `"pending"`, `"in_progress"`, `"completed"`, `"failed"`, `"error"`).
   - **`kind`:** First non-empty string among `update.kind`, `nested?.kind`.
   - **`rawName`:** First non-empty string among `update.name`, `update.toolName`, `nested?.name`, `nested?.toolName`.
   - **`rawTitle`:** First non-empty string among `update.title`, `nested?.title`.
   - **`rawInput`:** `asRecord(update["rawInput"]) ?? asRecord(update["input"]) ?? asRecord(nested?.["rawInput"]) ?? asRecord(nested?.["input"])`.
   - **`locations`:** First array among `update["locations"]`, `nested?.["locations"]`. If the first entry is an object with a non-empty string `path`, extract `firstLocationPath`.
   - **Deriving `toolName` and `summary`:**
     - If `rawTitle` is present, pass it through `normalizeAcpToolTitle(rawTitle)`:
       - Note: `normalizeAcpToolTitle` currently recognizes `<tool>: <preview>`. If `rawTitle` is a single token or phrase without `:` (e.g. `"shell"` or `"ls -la"`), `normalizeAcpToolTitle` returns `{ summary: rawTitle }`.
     - Resolve `toolName` with precedence:
       1. `normalizedTitle?.toolName` (when `rawTitle` had `<tool>: <preview>`)
       2. `rawName` (e.g. `"shell"`, `"read"`, `"write"`, `"edit"`, `"grep"`, `"glob"`)
       3. `kind` (e.g. `"execute"`, `"read"`, `"edit"`, `"search"`, `"fetch"`, `"think"`)
       4. `rawTitle` (only if `rawTitle` is a single identifier token `/^[a-zA-Z0-9_.-]+$/`)
     - Resolve `inputPreview` when `rawTitle` is absent or identical to `rawName`/`kind`:
       - Check `rawInput?.["command"]`, `rawInput?.["filePath"]`, `rawInput?.["path"]`, `rawInput?.["pattern"]`, `rawInput?.["query"]`, `rawInput?.["url"]`, or `firstLocationPath` (first non-empty string, trimmed and truncated to 120 chars).
     - Resolve `summary` with precedence:
       1. `normalizedTitle?.summary` (if `rawTitle` is present and `rawTitle !== rawName`)
       2. If `toolName` and `inputPreview` are both available: `${toolName}: ${inputPreview}`
       3. `rawTitle`
       4. `toolName`
       5. `"Running tool"`

2. **Per-`toolCallId` State Merging & Non-Redundant Progress Emission:**
   Inside `AcpDriver.startRun`:
   ```ts
   interface AcpToolCallState {
     toolName?: string;
     kind?: string;
     summary?: string;
     emittedCount: number;
   }
   const toolCalls = new Map<string, AcpToolCallState>();
   ```
   When `updateType === "tool_call" || updateType === "tool_call_update"`:
   - Extract `{ toolCallId, status, kind, toolName, summary, hasExplicitMetadata }` where `hasExplicitMetadata` is `true` when at least one of `rawTitle`, `rawName`, `kind`, or `inputPreview` was present on this `update`.
   - Merge with any existing state in `toolCalls.get(toolCallId)`:
     - `effectiveToolName = toolName ?? previous?.toolName`
     - `effectiveKind = kind ?? previous?.kind`
     - `effectiveSummary = (hasExplicitMetadata ? summary : undefined) ?? previous?.summary ?? "Running tool"`
   - **Rule for suppressing noisy/empty update events:**
     - If `updateType === "tool_call_update"` and `previous !== undefined`:
       - If `status === "completed" || status === "failed" || status === "cancelled"`, update the map entry and **return without calling `emitOnce({ type: "progress", ... })`** (completion of a tool call is not a new tool step and must not overwrite or increment `tool_call_count`).
       - If `previous.emittedCount > 0` and:
         - `!hasExplicitMetadata`, OR
         - (`effectiveToolName === previous.toolName` and `effectiveSummary === previous.summary`), OR
         - (`effectiveToolName === previous.toolName` and `previous.summary !== undefined` and `previous.summary !== "Running tool"`),
         then update `previous.summary = effectiveSummary` in the map and **return without emitting another `progress` event**. This guarantees that each distinct `toolCallId` increments `tool_call_count` **at most once** (when first announced, or if the initial `tool_call` had zero metadata and a later `in_progress` update supplied the first real tool name).
   - Otherwise, increment `emittedCount`, save state in `toolCalls`, and emit:
     ```ts
     emitOnce({
       type: "progress",
       ...(effectiveToolName !== undefined ? { toolName: effectiveToolName } : {}),
       summary: effectiveSummary,
     });
     ```

3. **Fail-Closed `read-only` Guardrail on Write/Execute Tool Calls (Issue #14):**
   In `AcpDriver`, define a helper `isWriteOrExecuteAcpTool(kind?: string, toolName?: string): boolean`:
   - Returns `true` if `kind?.toLowerCase()` is one of `"edit"`, `"write"`, `"delete"`, `"move"`, `"execute"`.
   - Or if `toolName?.toLowerCase()` matches `/^(?:write|edit|patch|multi_edit|apply_diff|create_file|delete|remove|move|rename|shell|bash|sh|zsh|cmd|powershell|pwsh|terminal|exec|run_command)$/`.
   - Inside `handleSessionUpdate` for `tool_call` / `tool_call_update`, **before** emitting `progress`:
     ```ts
     if (
       input.securityMode === "read-only" &&
       isWriteOrExecuteAcpTool(effectiveKind, effectiveToolName)
     ) {
       emitOnce({
         type: "needs_approval",
         approvalId: toolCallId ?? "acp-readonly-violation",
         summary: effectiveSummary,
       });
       settled = true;
       void terminateChild(child);
       return;
     }
     ```
     Because `input.securityMode === "read-only"`, `JobManager` receives `needs_approval` and immediately fails the job with `READ_ONLY_WRITE_DENIED` (`packages/core/src/jobs/index.ts:1134-1147`).

#### 2.2.2 `OpenCodeConfigSchema` & `inspectOpenCodeConfig` (`packages/drivers/src/opencode/index.ts`, `packages/drivers/src/opencode/selection.ts`)

1. Update the JSDoc on `requireMidRunPin` in `OpenCodeConfigSchema` (`packages/drivers/src/opencode/index.ts:46-47`) to clarify that in OpenCode 1.x HTTP it holds `permission.updated` events for a second verbal PIN, whereas in OpenCode 2.x ACP turns are authorized by the pre-flight verbal PIN because OpenCode 2.x does not emit `session/request_permission` by default.

---

### 2.3 `@any-agent-alexa/alexa-skill`

#### 2.3.1 Contextual `LaunchRequest` & `SwitchContextIntent` `target` Slot (`packages/alexa-skill/src/handlers/index.ts`)

1. **`LaunchRequest` handler (`packages/alexa-skill/src/handlers/index.ts:190-202`):**
   - Call `await gateway.startConversation(userId)`.
   - Call `const status = await gateway.getStatus(userId, locale)`.
   - If `status.found && (status.status === "queued" || status.status === "running" || status.status === "needs_approval")`:
     - Return `respond(input, status.speechText, strings.welcomeReprompt)` (keeping the session open with `shouldEndSession: false` so the user can immediately say *"confirmo con pin 1234"*, *"cómo va"*, or *"cancela la tarea"*).
   - Otherwise, return `respond(input, strings.welcome, strings.welcomeReprompt)`.

2. **`switchContext` handler (`packages/alexa-skill/src/handlers/index.ts:160-178`):**
   - Read `targetHint = slotValue(input, "target")`, `agentHint = slotValue(input, "agent")`, and `workspaceHint = slotValue(input, "project")`.
   - If `targetHint === undefined && agentHint === undefined && workspaceHint === undefined`:
     - Return `respond(input, strings.switchEmpty, strings.switchEmptyReprompt)`.
   - Pass `{ userId: userIdOf(input), locale, ...(agentHint !== undefined ? { agentHint } : {}), ...(workspaceHint !== undefined ? { workspaceHint } : {}), ...(targetHint !== undefined ? { targetHint } : {}) }` to `gateway.switchContext(...)`.

#### 2.3.2 Skill Manifest & Interaction Models (`packages/alexa-skill/skill-package/`)

1. **`packages/alexa-skill/skill-package/skill.json`:**
   - Add `"es-US"` under `publishingInformation.locales` with the same metadata as `"es-MX"`.

2. **All Four Interaction Models (`es-ES.json`, `es-MX.json`, `es-US.json` [NEW], `en-US.json`):**
   - **`SwitchContextIntent`:**
     - Replace `slots` with a single `AMAZON.SearchQuery` slot:
       ```json
       {
         "name": "SwitchContextIntent",
         "slots": [{ "name": "target", "type": "AMAZON.SearchQuery" }],
         "samples": [ ... ]
       }
       ```
     - Spanish samples (`es-ES.json`, `es-MX.json`, `es-US.json`):
       ```json
       "samples": [
         "cambia a {target}",
         "cambia al agente {target}",
         "cambia al proyecto {target}",
         "usa el proyecto {target}",
         "usa el agente {target}",
         "trabaja en {target}"
       ]
       ```
     - English samples (`en-US.json`):
       ```json
       "samples": [
         "switch to {target}",
         "switch to agent {target}",
         "switch to project {target}",
         "use project {target}",
         "use agent {target}",
         "work on {target}"
       ]
       ```
     - Remove the unused `AGENT_NAME` and `PROJECT_NAME` entries from `"types"` (or keep `"types": []`) in all four locale JSON files so the model has zero dead closed slot types.
   - **`StatusIntent` (add one-shot friendly utterances):**
     - Spanish (`es-ES.json`, `es-MX.json`, `es-US.json`):
       ```json
       "samples": [
         "cómo va",
         "cómo va la tarea",
         "cómo va mi tarea",
         "cuál es el estado",
         "ya terminó",
         "estado de la tarea",
         "qué pasó con la tarea"
       ]
       ```
     - English (`en-US.json`):
       ```json
       "samples": [
         "how is it going",
         "how is the task going",
         "how is my task going",
         "what is the status",
         "is it done",
         "task status",
         "what happened with the task"
       ]
       ```
   - **`ResultIntent` (add one-shot friendly utterances):**
     - Spanish (`es-ES.json`, `es-MX.json`, `es-US.json`):
       ```json
       "samples": [
         "léeme el resultado",
         "dime el resultado",
         "cuál es el resultado",
         "el resultado",
         "qué respondió",
         "qué dijo"
       ]
       ```
     - English (`en-US.json`):
       ```json
       "samples": [
         "read me the result",
         "give me the result",
         "what is the result",
         "the result",
         "what did it say",
         "what was the answer"
       ]
       ```
   - **`ConfirmPinIntent`:**
     - Keep `{ "name": "pin", "type": "AMAZON.FOUR_DIGIT_NUMBER" }` across all four models (now 100% consistent with `PIN_FORMAT_REGEX = /^\d{4}$/`).

3. **Add `tests/fixtures/alexa/es-US.json`:**
   - Mirror `tests/fixtures/alexa/es-MX.json` with `"locale": "es-US"`.

---

### 2.4 `@any-agent-alexa/cli`

#### 2.4.1 `init` (`packages/cli/src/commands/init.ts`)

1. Add `"es-US"` to `LOCALES`:
   ```ts
   const LOCALES = ["es-ES", "es-MX", "es-US", "en-US"] as const;
   ```
2. Update the interactive prompt label to `"Default locale (es-ES/es-MX/es-US/en-US)"`.
3. Update the `--pin` validation error message to `"Invalid --pin: expected 4 ASCII digits."`.

#### 2.4.2 `set-pin` (`packages/cli/src/commands/set-pin.ts`)

1. Update interactive prompt labels and validation messages from `"4-8 digit"` / `"4 to 8 ASCII digits"` to `"Enter 4-digit verbal PIN"` and `"Invalid PIN: expected 4 ASCII digits."`.

#### 2.4.3 `doctor` (`packages/cli/src/commands/doctor.ts`)

1. **Warn when `requireMidRunPin: true` is set on an OpenCode 2.x ACP agent (Issue #14):**
   In `checkDrivers()` (`packages/cli/src/commands/doctor.ts:259-270`), when `openCodeInspection !== null && openCodeInspection.ok`:
   - Check if `openCodeInspection.transport === "acp"` and `agent.driverConfig["requireMidRunPin"] === true`.
   - If true, and `result.ok === true`, emit `status: "warn"` (instead of `"pass"`) and append `"; WARN: OpenCode 2.x ACP does not emit session/request_permission by default; requireMidRunPin is ignored and write turns are gated by the pre-flight verbal PIN"` to `detail`.
2. **Avoid duplicate `selection.reason` in OpenCode `doctor` output:**
   - `OpenCodeDriver.healthcheck()` already prepends `${selection.reason}; ` to `result.detail`. In `doctor.ts:262`, format `selectionDetail` as `binary=${openCodeInspection.binary}, version=${openCodeInspection.version}, transport=${openCodeInspection.transport}; ` without repeating `${openCodeInspection.reason}; ` twice.

---

## 3. Verification & Offline Test Requirements

All existing tests must continue to pass (`pnpm clean && pnpm build && pnpm typecheck && pnpm test`), plus the following new/updated tests:

1. **`packages/core/test/policy.test.ts` & `packages/core/test/config.test.ts`:**
   - Verify `PIN_FORMAT_REGEX`, `hashPin`, and `verifyPin` accept 4-digit PINs (`"1234"`) and reject 3-digit (`"123"`) and 5–8 digit (`"12345"`, `"12345678"`) PINs.
   - Verify `SupportedLocaleSchema` accepts `"es-US"`.
   - Verify `speechLanguage("es-US")` returns `"es-US"`.
   - Verify `BridgeConfigSchema` defaults `sessions.resetOnLaunch` to `false`.

2. **`packages/core/test/router.test.ts`:**
   - Verify `resolve({ userId, targetHint })` resolves:
     - Unqualified agent aliases (e.g. `"claude"`, `"open code"`).
     - Unqualified custom workspace aliases (e.g. `"lab"`, `"remoto"`, `"escritura"`).
     - Qualified workspace targets (`"proyecto lab"`, `"el proyecto remoto"`, `"project backend"`, `"workspace api"`).
     - Qualified agent targets (`"agente claude"`, `"el agente hermes"`, `"agent codex"`).
     - Compound targets (`"Claude en lab"`, `"OpenCode en el proyecto remoto"`, `"Claude in backend"`).
     - Ambiguous or unknown targets fail closed (`AMBIGUOUS_MATCH`, `WORKSPACE_NOT_FOUND`, `AGENT_NOT_FOUND`).

3. **`packages/core/test/job-manager.test.ts`:**
   - Verify `startConversation(userId)` does not clear sessions by default (`resetOnLaunch: false`).
   - Verify that even when `sessions.resetOnLaunch: true`, `startConversation(userId)` preserves sessions if the user has an active `running` or `needs_approval` job, and clears sessions once the job is terminal.

4. **`packages/drivers/test/acp.test.ts` & `packages/drivers/test/opencode-acp.test.ts`:**
   - Add an OpenCode 2.4.3 fixture test emitting the exact sequence observed on the real device:
     1. `{"sessionUpdate":"tool_call","toolCallId":"call_1","name":"shell","title":"shell","kind":"execute","status":"pending","locations":[{"path":"/Users/mikel/any-agent-alexa-voice-lab"}],"rawInput":{"cwd":"/Users/mikel/any-agent-alexa-voice-lab"}}`
     2. `{"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"in_progress","kind":"execute","title":"ls -la","rawInput":{"command":"ls -la","cwd":"/Users/mikel/any-agent-alexa-voice-lab"}}`
     3. `{"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"completed"}` (without `title`/`kind`/`name`)
   - Verify that:
     - `toolCallCount` is incremented only once for `call_1` (not 3 times),
     - `lastToolName` is preserved (not overwritten with `null` or `"Running tool"` on the `completed` update),
     - `formatToolProgressSpeech` narrates `"OpenCode está ejecutando un comando en la terminal"` / `"OpenCode is running a terminal command"` instead of `"Running tool"`.
   - Verify that in `securityMode: "read-only"`, receiving a `tool_call` with `kind: "edit"` or `kind: "execute"` (or `name: "write"` / `"shell"`) without a prior `session/request_permission` immediately terminates the run and emits `needs_approval`, causing `JobManager` to fail the job with `READ_ONLY_WRITE_DENIED`.

5. **`packages/alexa-skill/test/skill-package.test.ts` & `packages/alexa-skill/test/handlers.test.ts`:**
   - Expand `describe.each` to `["es-ES", "es-MX", "es-US", "en-US"]`.
   - Verify `skill.json` declares `["en-US", "es-ES", "es-MX", "es-US"]`.
   - Verify `SwitchContextIntent` uses a single `target: AMAZON.SearchQuery` slot with valid carrier phrases, and `ConfirmPinIntent` uses `pin: AMAZON.FOUR_DIGIT_NUMBER`.
   - Verify `LaunchRequest` returns the live status/PIN challenge speech when the user has a `running` or `needs_approval` job, and returns `strings.welcome` when the user has no active job or only a completed job.
   - Verify `SwitchContextIntent` handler forwards `slots.target.value` as `targetHint` to `gateway.switchContext`.

6. **`packages/cli/test/cli.test.ts`:**
   - Verify `init --locale es-US` succeeds and writes `"defaultLocale": "es-US"`.
   - Verify `set-pin` and `init --pin` reject 5-digit PINs (`"12345"`) and accept 4-digit PINs (`"1234"`).
   - Verify `doctor` emits `status: "warn"` when an OpenCode 2.x agent has `requireMidRunPin: true`.
