# SPEC — Test-Round Bug Fixes & UX Hardening (`#63`–`#77`)

- **Base commit:** `75432d0` (`main`, post PR #61 & PR #62)
- **Target branch:** `fix/issues-63-77`
- **Tracked GitHub Issues:** `#63`, `#64`, `#65`, `#66`, `#67`, `#68`, `#69`, `#70`, `#71`, `#72`, `#73`, `#74`, `#75`, `#76`, `#77`
- **Status:** Ready for parallel implementation across 5 tracks

---

## 1. Purpose & Context

This specification defines the implementation for all 15 open issues discovered during controlled live testing on `75432d0` against real Amazon Echo Dot hardware, `ask-cli v2.30.7`, `alexacli`, `opencode v2.6.7`, and `agy 1.6.4`.

All product, UX, and security trade-offs have been explicitly decided and approved by the maintainer, including live protocol verification of `opencode v2.6.7 acp` and `agy 1.6.4 acp`.

---

## 2. Non-Negotiable Engineering & Security Constraints

Every track must comply with [AGENTS.md](../AGENTS.md):

1. **Strict package DAG:** `cli -> bridge-server -> alexa-skill -> core` and `bridge-server -> drivers -> core`. Never introduce reverse or sideways imports.
2. **No shell injection:** every subprocess spawn uses explicit argument arrays with `shell: false`. Never interpolate user transcripts into shell commands.
3. **Fail-closed auth & policy:** preserve ASK signature/timestamp verification, exact `applicationId`, strict `allowedUserIds`, and 4-digit verbal PIN hashing/lockout. `AMAZON.YesIntent` / `AMAZON.NoIntent` must never resolve a `needs_approval` record or bypass pre-flight or mid-run PIN gates.
4. **Progress target sanitization:** `sanitizeProgressTarget` remains fail-closed; never persist or speak raw paths, CLI flags/arguments, credentials, URL queries, or sensitive filenames.
5. **Literal locale catalogs:** `packages/core/src/voice/locales/*.json` contain plain literal string arrays only; router matchers escape literals before regex compilation. `PLATFORM_RESERVED_WORDS` remains hardcoded and immutable.
6. **Read-only ACP invariant (explicit maintainer refinement):** `AcpDriver` remains fail-closed on all file writes/edits/deletes/moves and arbitrary shell execution. In `read-only` mode, `OpenCodeDriver` 2.x selects `sessionMode: 'plan'`, and `AcpDriver` permits **only** pre-execution shell commands explicitly validated by a strict, shell-metacharacter-free read-only inspection allowlist (`packages/drivers/src/acp/readonly-commands.ts`). Update `AGENTS.md` in Track 3 to document this approved rule.
7. **Offline testability:** every change must be covered by deterministic offline Vitest tests (request fixtures, fake drivers, fake `ask`/`alexacli` subprocesses).
8. **English-only repository rule & minimal comments:** all docs, identifiers, code comments, commit messages, and developer-facing CLI output must be in English (localized strings belong only in voice catalogs, interaction models, and locale fixtures). Add comments only for non-obvious invariants or protocol quirks (*why*, never *what*).

---

## 3. Parallel Execution Plan (5 Tracks & File Ownership)

The work is partitioned into **5 independent tracks** for parallel coding agents. Most files are disjoint; the few shared touchpoints are listed explicitly so the integrator merges cleanly without conflicts.

| Track | Scope (Issues) | Primary Owned Files | Shared Touchpoints (Coordinate Keys/Methods) |
| --- | --- | --- | --- |
| **Track 1** — Alexa Live-Call | `#64`, `#65` | `packages/alexa-skill/skill-package/interactionModels/custom/*.json`, `packages/alexa-skill/src/i18n.ts`, `packages/alexa-skill/test/*`, `README.md`, `skills/aata-setup/SKILL.md`, `skills/aata-echo/SKILL.md` | `packages/alexa-skill/src/handlers/index.ts` (`handleYesNo`, `stopHandler` response), `packages/core/src/voice/locales/{es,en}.json` (`dialog` keys only) |
| **Track 2** — Outbound, Context & Router | `#66`, `#70`, `#72`, `#77` | `packages/core/src/contracts/index.ts`, `packages/core/src/router/index.ts`, `packages/core/src/router/locale-routing.ts`, `packages/core/src/outbound/alexacli-provider.ts`, `packages/core/src/outbound/echo-channel.ts`, `packages/core/src/outbound/dispatcher.ts`, `packages/core/test/*` | `packages/core/src/jobs/index.ts` (deferred Echo notifications, `switchContext`, `endVoiceSession`), `packages/alexa-skill/src/handlers/index.ts` (`sessionEndedHandler` / `stopHandler` calling `gateway.endVoiceSession?.(...)`), `packages/core/src/voice/locales/{es,en}.json` (`routing` + `messages.contextSwitchedWorkspaceDefault*`) |
| **Track 3** — ACP Drivers | `#67`, `#71` | `packages/drivers/src/acp/index.ts`, `packages/drivers/src/acp/readonly-commands.ts` (new), `packages/drivers/src/opencode/index.ts`, `packages/drivers/test/*`, `AGENTS.md` | `packages/core/src/contracts/index.ts` (optional `isUpdate?: boolean` on `progress` event), `packages/core/src/jobs/index.ts` (`readOnlyDeniedSpeech`, `isUpdate` count preservation), `packages/core/src/voice/locales/{es,en}.json` (`messages.readOnlyWriteDenied*`) |
| **Track 4** — ASK Skill Publisher | `#63`, `#68` | `packages/alexa-skill/src/publisher/contracts.ts`, `packages/alexa-skill/src/publisher/ask-cli.ts`, `packages/alexa-skill/src/publisher/orchestrator.ts`, `tests/fixtures/fake-ask.mjs`, `packages/alexa-skill/test/publisher*.test.ts` | None |
| **Track 5** — CLI & Bridge Diagnostics | `#69`, `#73`, `#74`, `#75`, `#76` | `packages/cli/src/index.ts`, `packages/cli/src/commands/common.ts`, `packages/cli/src/commands/doctor.ts`, `packages/cli/src/commands/echo.ts`, `packages/cli/src/commands/security.ts`, `packages/cli/src/commands/skill.ts`, `packages/bridge-server/src/app.ts`, `packages/cli/test/*`, `packages/bridge-server/test/*` | None |

---

## 4. Detailed Track Specifications

### Track 1 — Alexa Live-Call Models & Follow-up State Machine (`#64`, `#65`)

#### 4.1.1 Issue `#64` — Remove Semantic Carrier Prefixes from `AskAgentIntent`

**Problem:**
Alexa `AMAZON.SearchQuery` slots require a carrier phrase, and Alexa **strips the carrier phrase** before populating `intent.slots.query.value`. PR #62 added semantic action verbs and interrogatives (`crea`, `arregla`, `busca`, `explica`, `haz`, `sigue`, `continúa`, `qué`, `cómo`, `por qué`, `cuál`; `create`, `fix`, `find`, `explain`, `do`, `run`, `continue`, `how`, `why`, `which`), and earlier models also had `revisa`, `check`, and `what is`. Every matched prefix is silently stripped before reaching the agent and policy/audit logs.

**Requirements:**
1. Across all 4 interaction models (`packages/alexa-skill/skill-package/interactionModels/custom/es-ES.json`, `es-MX.json`, `es-US.json`, `en-US.json`), restrict `AskAgentIntent` sample utterances strictly to **non-semantic wrapper/connector prefixes**:
   - **Spanish (`es-ES`, `es-MX`, `es-US`):**
     ```json
     [
       "dile a {query}",
       "pregúntale a {query}",
       "pregunta {query}",
       "dime {query}",
       "consulta {query}",
       "puedes {query}",
       "quiero {query}",
       "necesito {query}",
       "que {query}",
       "con {query}",
       "sobre {query}",
       "ahora {query}",
       "y {query}",
       "pero {query}",
       "entonces {query}",
       "también {query}"
     ]
     ```
     Remove: `"revisa {query}"`, `"explica {query}"`, `"explícame {query}"`, `"haz {query}"`, `"arregla {query}"`, `"busca {query}"`, `"crea {query}"`, `"qué {query}"`, `"cómo {query}"`, `"por qué {query}"`, `"cuál {query}"`, `"sigue {query}"`, `"continúa {query}"`.
   - **English (`en-US`):**
     ```json
     [
       "ask {query}",
       "tell it to {query}",
       "tell me {query}",
       "can you {query}",
       "i want to {query}",
       "i need to {query}",
       "that {query}",
       "to {query}",
       "about {query}",
       "now {query}",
       "and {query}",
       "but {query}",
       "then {query}",
       "also {query}"
     ]
     ```
     Remove: `"check {query}"`, `"what is {query}"`, `"explain {query}"`, `"do {query}"`, `"fix {query}"`, `"find {query}"`, `"create {query}"`, `"how {query}"`, `"why {query}"`, `"which {query}"`, `"continue {query}"`, `"run {query}"`.
2. Verify all 4 models remain valid buildable ASK interaction models (single `AMAZON.SearchQuery` per intent, non-empty carrier phrase before `{query}`, no duplicate samples).
3. Update user- and agent-facing documentation and spoken hints so users and coding agents know how to phrase voice requests cleanly (using a wrapper phrase such as *"dile a Claude que..."* / *"dime qué archivos hay"* / *"ahora crea..."* or *"tell Claude to..."* / *"tell me what files exist"* / *"now create..."*):
   - [README.md](../README.md): add a concise "Speaking naturally with Alexa carriers" subsection under Voice / Usage explaining why wrapper phrases preserve action verbs and question words, with concrete ES/EN examples, plus how to say *"no"* vs *"salir"* / *"stop"* / *"close"*.
   - [skills/aata-setup/SKILL.md](../skills/aata-setup/SKILL.md): add a short post-setup voice usage tip note that agents can share with the user after pairing/starting the bridge.
   - `packages/core/src/voice/locales/es.json` and `en.json`: ensure `dialog.help`, `dialog.fallback`, and `dialog.askEmptyReprompt` clearly demonstrate non-semantic wrapper phrases (and mention *"salir"* / *"stop"* to close).
4. Add a regression test in `packages/alexa-skill/test/` asserting across all locales in `locales-manifest.json` that no `AskAgentIntent` sample uses a forbidden semantic verb or interrogative prefix (`crea`, `arregla`, `busca`, `explica`, `explícame`, `revisa`, `haz`, `sigue`, `continúa`, `qué`, `cómo`, `por qué`, `cuál`, `create`, `fix`, `find`, `explain`, `check`, `do`, `run`, `continue`, `what`, `what is`, `how`, `why`, `which`).

#### 4.1.2 Issue `#65` — Safe `AMAZON.NoIntent` / `AMAZON.YesIntent` & Explicit Close in `agent_followup`

**Problem:**
In `packages/alexa-skill/src/handlers/index.ts:558-561`, `handleYesNo` forwards both `Yes` and `No` during `agent_followup` to `executeAsk()`. When the workspace is in `confirm-write` mode, replying `"No"` to an agent's closing question creates a bogus job with `prompt: "No"` and demands the 4-digit verbal PIN.

**Requirements:**
1. **`AMAZON.NoIntent` during `agent_followup`:**
   - Do **not** call `executeAsk()` or `gateway.ask()`.
   - Do **not** create any job or pending approval.
   - Clear `pendingAction` (`setPendingAction(input, undefined)`).
   - Keep the Alexa session **open** (`shouldEndSession: false`) with a localized neutral acknowledgment and `reprompt: strings.liveReprompt`:
     - Add dialog key `followupDeclined` to `packages/core/src/voice/locales/{es,en}.json` (and expose via `stringsForLocale` / `dialogMessage`):
       - `es`: `"De acuerdo. Dime si necesitas algo más, o di salir para cerrar."`
       - `en`: `"Okay. Let me know if you need anything else, or say stop or close to end the call."`
2. **`AMAZON.YesIntent` during `agent_followup`:**
   - Continue forwarding `strings.yesUtterance` through `executeAsk(input, gateway, defaultLocale, options, strings.yesUtterance)` so follow-up confirmations work naturally through the normal policy pipeline.
   - Preserve the security invariant: if `status.status === 'needs_approval'`, neither `AMAZON.YesIntent` nor `AMAZON.NoIntent` may resolve the approval or bypass the PIN gate (already guarded above `agent_followup` in `handleYesNo` — keep and cover with tests).
3. **Explicit closing words (`salir`, `cerrar`, `close`):**
   - Add explicit samples to `AMAZON.StopIntent` in the interaction models so natural exit commands reliably map to `stopHandler` (`shouldEndSession: true`):
     - `es-ES.json`, `es-MX.json`, `es-US.json`: `"samples": ["salir", "cerrar"]`
     - `en-US.json`: `"samples": ["close", "exit"]`
   - `AMAZON.StopIntent` and `AMAZON.CancelIntent` continue closing the skill cleanly (`shouldEndSession: true`, `strings.goodbye`).
4. **Tests:**
   - Add offline handler tests in `packages/alexa-skill/test/` verifying:
     - `agent_followup` + `AMAZON.NoIntent` in a `confirm-write` workspace: `gateway.ask` is **not** called, no job/PIN prompt is created, `shouldEndSession` is `false`, `pendingAction` is cleared, and `reprompt` is set.
     - `agent_followup` + `AMAZON.YesIntent` still calls `gateway.ask` with `yesUtterance`, and when `confirm-write` returns `needs_approval`, Alexa prompts for the PIN (`confirmPinReprompt`).
     - `AMAZON.StopIntent` closes the session (`shouldEndSession: true`) and never invokes `gateway.ask`.
     - Pending `needs_approval` + `AMAZON.YesIntent` / `AMAZON.NoIntent` never resolves approval and re-prompts for the PIN.

---

### Track 2 — Outbound Lifecycle, Context Switching & Network Errors (`#66`, `#70`, `#72`, `#77`)

#### 4.2.1 Issue `#66` — Suppress & Defer Conflicting Echo Terminal Notifications While Voice Session Is Active

**Problem:**
When an async job finishes (`completed`, `failed`, or `needs_approval`) while the user's Alexa skill session is still active on the same Echo device, `NotificationDispatcher` fires `alexacli speak` immediately, which interrupts and terminates the active custom skill session on real Echo hardware. `job.progress` already checks `!activelyPolling`, but terminal/approval notifications do not.

**Requirements:**
1. **Voice session lifecycle hook on `BridgeGateway` (`packages/core/src/contracts/index.ts`):**
   - Add optional method:
     ```ts
     endVoiceSession?(userId: string, deviceId?: string): Promise<void> | void
     ```
   - In `packages/alexa-skill/src/handlers/index.ts`, invoke `await gateway.endVoiceSession?.(userIdOf(input), deviceIdOf(input))` (wrapped in best-effort `try/catch`) inside `sessionEndedHandler` and `stopHandler`.
2. **Channel targeting awareness (`packages/core/src/outbound/contracts.ts`, `echo-channel.ts`, `dispatcher.ts`):**
   - Add an optional pure helper or predicate on `NotificationChannel` (e.g. `targetsActiveVoiceDevice?(deviceId: string | null): boolean`) implemented on `EchoNotificationChannel`:
     - Returns `true` when `this.mode === 'announce'` (announces on all Echo devices, always conflicting with an active voice session).
     - Returns `true` when `this.mode === 'speak'` and the channel's resolved target device for `deviceId` (via `deviceMap[deviceId] ?? defaultDevice`) is non-empty — i.e., if the channel will speak on the Echo bound to the active voice session's `deviceId` (or falls back to `defaultDevice` when `deviceId` is unknown/unmapped).
     - Returns `false` if `this.mode === 'speak'` and the channel explicitly targets a *different* Echo device than the active session's mapped device (e.g. a second Echo channel configured with a distinct `defaultDevice` when `deviceMap` does not route `deviceId` to it).
     - Webhook channels omit `targetsActiveVoiceDevice` (treated as `false`), so **webhooks always fire immediately** and are never delayed or suppressed.
   - Allow `NotificationDispatcher.notify(input, options?: { filterChannel?: (channel: NotificationChannel) => boolean })` (or separate `notifyImmediate` / `notifyChannels` helper) so `JobManager` can dispatch immediately to non-conflicting channels while deferring only the conflicting Echo channel(s).
3. **Active-session suppression & deferred delivery in `JobManager` (`packages/core/src/jobs/index.ts`):**
   - Track per-user/per-job voice activity:
     - When `ask()`, `confirmPin()`, or `waitForStatus()` returns a `pending` result (setting `entry.notifyOnTerminal = true`), record `entry.voiceSessionActive = true` and `entry.lastVoicePollAt = Date.now()` and `entry.detachedFromVoice = false`.
     - Track active deferred terminal deliveries per job (e.g. `Map<string, DeferredTerminalNotification>` keyed by `jobId`, storing `{ userId, deviceId, event, options, timer }`).
     - When `completeJob`, `failJob`, or `needs_approval` runs with `entry.notifyOnTerminal === true`:
       - Immediately dispatch to all **non-conflicting** channels (e.g., webhooks and non-matching Echo channels).
       - Check whether a conflicting Echo channel should be deferred:
         ```ts
         const recentPoll =
           entry.lastVoicePollAt !== null &&
           Date.now() - entry.lastVoicePollAt <= VOICE_POLL_GRACE_MS
         const activeVoice =
           !entry.detachedFromVoice && (entry.voiceSessionActive || recentPoll)
         ```
       - If `!activeVoice` (user already detached with `"No"`, session ended, or grace window elapsed): dispatch immediately to the Echo channels too.
       - If `activeVoice`: do **not** dispatch to conflicting Echo channels yet. Store a deferred entry with a fallback `setTimeout` (`timer.unref?.()`) for `VOICE_POLL_GRACE_MS` (respecting `remaining` time since `lastVoicePollAt` or full `VOICE_POLL_GRACE_MS` if `voiceSessionActive`).
     - **Cancellation on voice consumption:** whenever `waitForStatus`, `getStatus`, `getResult`, or `confirmPin` delivers/resolves that `jobId`'s terminal or `needs_approval` state to the user by voice, cancel and remove any deferred Echo notification for `jobId` (clear its timer) so no duplicate TTS fires later.
     - **Immediate flush on session end or detach:**
       - `endVoiceSession(userId, deviceId)`: marks matching `ActiveRun` entries as `voiceSessionActive = false` and immediately flushes (dispatches & deletes) any pending deferred Echo notifications for that `userId` (respecting `deviceId` if provided).
       - `detachFromVoice(userId, jobId)`: sets `detachedFromVoice = true` and `voiceSessionActive = false`; if a deferred notification is already queued for that job, flushes it immediately.
     - **Shutdown cleanup:** `JobManager.shutdown()` clears all deferred timers without firing stale notifications.
4. **Tests:**
   - Offline tests in `packages/core/test/` and `packages/alexa-skill/test/` covering:
     - Job completes while voice session is active -> webhook fires immediately, Echo channel is suppressed; user calls `waitForStatus`/`getResult` -> deferred Echo notification is cancelled (never speaks).
     - Job completes while voice session is active -> user closes skill (`SessionEndedRequest` -> `endVoiceSession`) without reading result -> deferred Echo notification fires immediately after session end.
     - Job completes while voice session is active -> no further turn arrives -> deferred Echo notification fires when `VOICE_POLL_GRACE_MS` expires (use fake timers).
     - Job completes after user said `"No"` (`detachFromVoice`) -> Echo notification fires immediately.
     - `job.failed` and `job.needs_approval` follow the same active-voice deferral rules.
     - `JobManager.shutdown()` clears pending deferred timers cleanly.

#### 4.2.2 Issue `#70` — Classify DNS/Network Errors Separately from `ALEXACLI_AUTH_EXPIRED`

**Problem:**
In `packages/core/src/outbound/alexacli-provider.ts:88-92`, `looksLikeAuthFailure` matches broad substrings (`auth|authentication|token|cookie|...`). Transient DNS/network failures like `authentication failed: token exchange request failed: Post "https://api.amazon.com/ap/exchangetoken/cookies": dial tcp: lookup api.amazon.com: no such host` are misclassified as `ALEXACLI_AUTH_EXPIRED`.

**Requirements:**
1. Add `looksLikeNetworkFailure(value: string): boolean` in `packages/core/src/outbound/alexacli-provider.ts` matching:
   - `no such host`, `dial tcp`, `connection refused`, `network is unreachable`, `host is unreachable`, `no route to host`, `i/o timeout`, `tls handshake timeout`, `econnrefused`, `enotfound`, `etimedout`, `eai_again`, `econnreset`.
2. Check `looksLikeNetworkFailure(combined)` **before** `looksLikeAuthFailure(combined)` in `AlexacliOutboundProvider`'s error classification.
3. Return `new AlexacliProviderError('ALEXACLI_FAILED', \`alexacli network/DNS error: ${scrubbedSummary}\`)` (using existing code `ALEXACLI_FAILED`, never suggesting `alexacli auth`, and preserving secret scrubbing).
4. Add unit tests in `packages/core/test/alexacli-provider.test.ts` covering the exact `dial tcp: lookup api.amazon.com: no such host` message (even when it contains `authentication failed: token exchange...`), `ECONNREFUSED`, `i/o timeout`, and verifying genuine auth errors without network indicators still return `ALEXACLI_AUTH_EXPIRED`.

#### 4.2.3 Issue `#72` — Natural Compound `SwitchContextIntent` Phrases (Both Orders) & Audit Failed Switches

**Problem:**
1. Saying *"Cambia al agente claude y al proyecto repositorio"* fails with `AGENT_NOT_FOUND` because `AgentWorkspaceResolver` only parses `"<agent> en/in/on <workspace>"`.
2. Natural reverse-order phrases (*"cambia al proyecto repositorio y al agente claude"*, *"switch to project repo and agent claude"*) are also unsupported.
3. Failed `SwitchContextIntent` calls return immediately in `packages/core/src/jobs/index.ts:1790` without inserting an `audit_logs` entry.

**Requirements:**
1. **Locale catalogs (`packages/core/src/voice/locales/es.json`, `en.json` and Zod catalog schema in `packages/core/src/voice/catalog.ts`):**
   - Extend `routing.compoundSeparators` with natural conjunction phrases for `<agent> + <workspace>`:
     - `es.json`: add `"y al proyecto"`, `"y el proyecto"`, `"y en el proyecto"`, `"y al workspace"`, `"y el workspace"`, `"y al repositorio"`, `"y el repositorio"`, `"y al repo"`, `"y el repo"`.
     - `en.json`: add `"and the project"`, `"and project"`, `"and the workspace"`, `"and workspace"`, `"and the repository"`, `"and repository"`, `"and repo"`.
   - Add `routing.reverseCompoundSeparators` (optional with default `[]` in Zod schema for backward compatibility with custom registered locales) for `<workspace> + <agent>`:
     - `es.json`: `["y al agente", "y el agente", "con el agente", "con agente"]`
     - `en.json`: `["and the agent", "and agent", "with the agent", "with agent"]`
   - All entries must remain plain literal strings escaped via `escapeRegExp` before compiling regexes in `packages/core/src/router/locale-routing.ts`.
2. **Router parsing (`packages/core/src/router/index.ts`, `locale-routing.ts`):**
   - Add `reverseCompoundTarget` and `agentQualifierPrefix` matchers in `buildTargetMatchers`.
   - In `resolveCleanedTarget`:
     - Handle `<agent> <compoundSeparators> <workspace>` (stripping optional leading `agentQualifierPrefix` from `left` and optional `workspaceQualifierPrefix` from `right`, so `"al agente claude y al proyecto repositorio"` cleanly yields `left = "claude"`, `right = "repositorio"`).
     - Handle `<workspace> <reverseCompoundSeparators> <agent>` (stripping optional leading `workspaceQualifierPrefix` from `left` and optional `agentQualifierPrefix` from `right`, so `"al proyecto repositorio y al agente claude"` cleanly yields `workspaceHint = "repositorio"`, `agentHint = "claude"`).
     - Preserve existing exact/fuzzy ambiguity and failure error codes (`AGENT_NOT_FOUND`, `WORKSPACE_NOT_FOUND`, `AMBIGUOUS_MATCH`).
3. **Audit failed switches (`packages/core/src/jobs/index.ts`):**
   - In `JobManager.switchContext`, when `!resolution.ok`, call `this.store.insertAuditLog`:
     ```ts
     this.store.insertAuditLog({
       userId: input.userId,
       intentName: 'SwitchContextIntent',
       agentId: null,
       workspaceId: null,
       action: 'switch_context',
       outcome: 'rejected',
       detail: formatSwitchFailureDetail(resolution.errorCode, input),
     })
     ```
   - `formatSwitchFailureDetail` builds `${errorCode}: ${sanitizedHint}` using single-line whitespace normalization and caps total length at 200 characters (omitting `: ...` if all hints are empty).
4. **Tests:**
   - Router unit tests in `packages/core/test/router.test.ts` covering ES/EN direct and reverse compound phrases (including with leading `"al agente"` / `"al proyecto"` / `"agent"` / `"project"` qualifiers).
   - `JobManager` unit tests verifying `audit_logs` records `action: 'switch_context'`, `outcome: 'rejected'`, and the sanitized detail on failed switches.

#### 4.2.4 Issue `#77` — Workspace `defaultAgentId` Adoption on Workspace Switch & Sticky Agent Preservation Across Restart

**Problem:**
During controlled testing, `active_agent_id` appeared to switch from `agy` to `opencode` (`labpin.defaultAgentId`) while retaining `labpin`. Maintainer decision:
1. When the user **explicitly switches to a workspace without naming an agent** (e.g., *"usa el proyecto labpin"*), if that workspace defines an enabled `defaultAgentId`, AATA should adopt `workspace.defaultAgentId` and **explicitly announce it** (e.g., *"Proyecto cambiado a labpin, agente por defecto OpenCode."* / *"Switched to project labpin, default agent OpenCode."*).
2. When the user **does not switch context** (normal asks, `LaunchRequest`, bridge daemon restart), the persisted sticky `active_agent_id` in SQLite `user_context` must **always** be preserved unless disabled or explicitly changed.

**Requirements:**
1. **Resolver rule (`packages/core/src/router/index.ts`):**
   - In `AgentWorkspaceResolver.resolve`:
     - When `workspaceHint !== undefined && agentHint === undefined`:
       - If the resolved `workspaceId` has a configured `defaultAgentId` that is enabled, resolve `agentId` to `workspace.defaultAgentId` (overriding any previous `context.activeAgentId` from another workspace).
       - Otherwise (workspace has no `defaultAgentId` or it is disabled), fall back to sticky `context.activeAgentId` -> `config.defaults.agentId` -> single enabled agent.
     - When `workspaceHint === undefined && agentHint === undefined` (normal asks, `LaunchRequest`, post-restart):
       - Keep exact sticky precedence: `context.activeAgentId` (if enabled) -> `workspace.defaultAgentId` -> `config.defaults.agentId` -> single enabled agent.
   - Include `usedWorkspaceDefaultAgent?: boolean` on the success variant of `RouterResolution` (true when `workspaceHint !== undefined && agentHint === undefined` and `workspace.defaultAgentId` was selected).
2. **Spoken feedback in `JobManager.switchContext` (`packages/core/src/jobs/index.ts` + `es.json` / `en.json`):**
   - Add localized messages to `packages/core/src/voice/locales/{es,en}.json`:
     - `contextSwitchedWorkspaceDefaultLive`:
       - `es`: `"Proyecto cambiado a {workspace}, agente por defecto {agent}. Te escucho."`
       - `en`: `"Switched to project {workspace}, default agent {agent}. Go ahead."`
     - `contextSwitchedWorkspaceDefaultAskNewSession`:
       - `es`: `"Proyecto cambiado a {workspace}, agente por defecto {agent}. Ya tienes una sesión anterior con él, ¿quieres iniciar una sesión nueva?"`
       - `en`: `"Switched to project {workspace}, default agent {agent}. You already have a previous session with them. Do you want to start a new session?"`
   - When `resolution.usedWorkspaceDefaultAgent === true` and `workspaceDisplayName !== undefined`, use these messages instead of the generic `contextSwitchedWorkspaceLive` / `contextSwitchedAskNewSession`.
3. **Tests:**
   - Regression tests in `packages/core/test/router.test.ts` and `packages/core/test/job-manager.test.ts`:
     - Bridge restart simulation (close & reopen `SqliteStore` on the same DB file + new `JobManager`) with persisted `(activeAgentId: 'agy', activeWorkspaceId: 'labpin')` where `labpin.defaultAgentId = 'opencode'` and `defaults.agentId = 'agy'`, followed by `startConversation()` (`LaunchRequest`) and `ask()` without hints -> **must** run on `agy` in `labpin`.
     - Explicit `switchContext({ targetHint: 'proyecto labpin' })` while active agent is `agy` -> switches to `labpin` and adopts `opencode` (`labpin.defaultAgentId`), persists `(opencode, labpin)`, and speaks the explicit workspace+default-agent message.
     - Explicit `switchContext({ targetHint: 'proyecto sin-default' })` where workspace has no `defaultAgentId` -> keeps sticky `agy`.
     - Explicit `switchContext({ targetHint: 'agy en labpin' })` -> uses explicit `agy` (does not override with `labpin.defaultAgentId`).

---

### Track 3 — ACP Drivers Read-Only Inspection & Smart Progress Targets (`#67`, `#71`)

#### 4.3.1 Issue `#67` — Safe Read-Only Inspection on `opencode 2.x` & `agy` ACP + Enriched `READ_ONLY_WRITE_DENIED` Speech

**Empirical Probe Findings (verified on `opencode v2.6.7` and `agy 1.6.4`):**
- `opencode v2.6.7` **does NOT emit `session/request_permission`** by default for `shell`, `write`, or `edit`. Therefore, the existing `aata doctor` warning (`packages/cli/src/commands/doctor.ts:478`) **remains accurate and must be kept**.
- `opencode v2.6.7` **advertises `mode = "plan"`** (*"Read-only agent for exploring the codebase and planning work before implementation."*). When `sessionMode: 'plan'` is sent, OpenCode uses its native `read` tool for directories and files without calling `shell`.
- `agy 1.6.4` in `plan` mode still attempts `run_command` (`ls -la`, `find ...`) for directory inspection, and **provides the full `rawInput.CommandLine` both in the initial `tool_call` and in `session/request_permission` before executing**.

**Requirements:**
1. **`OpenCodeDriver` 2.x (`packages/drivers/src/opencode/index.ts`):**
   - In `acpConfig(config, securityMode)` (pass `input.securityMode` from `startRun`):
     - When `securityMode === 'read-only'`, set `sessionMode: 'plan'`.
     - Leave `sessionMode` unset for `confirm-write` / `auto`.
   - `AcpProcessPool` already includes `sessionMode` in `buildAcpPoolKey`, preserving security isolation between `read-only` and writable pools.
   - Keep the existing `aata doctor` OpenCode 2.x `requireMidRunPin` warning untouched (confirmed still accurate on `opencode v2.6.7`).
2. **Strict Read-Only Shell Inspection Allowlist (`packages/drivers/src/acp/readonly-commands.ts`):**
   - Create a dedicated, pure, fail-closed module exporting `isSafeReadOnlyShellCommand(rawCommand: string, workspaceCwd?: string): boolean`.
   - **Global rejections (fail-closed before token parsing):**
     - Empty/whitespace-only string, length > 512 chars, or contains NUL (`\0`), newline (`\n`/`\r`).
     - Any shell control/expansion syntax anywhere in the command: `|`, `;`, `&`, `` ` ``, `$(`, `<`, `>`, `(`, `)`, `{`, `}`, `\`, or unquoted `$` variable expansion.
     - Leading environment assignments (`FOO=bar ...`), command wrappers (`env`, `sudo`, `sh`, `bash`, `zsh`, `xargs`, `eval`, `exec`, `nohup`, `timeout`, `command`).
   - **Shell-free tokenization:** split into argv respecting simple single/double-quoted tokens (reject unbalanced quotes or escaped quotes).
   - **Workspace path confinement & sensitive-file protection:**
     - If `workspaceCwd` is provided, inspect path-like arguments (arguments not starting with `-`, or values of path flags): reject `..` traversal components, reject `~` home expansion, and reject any absolute path that resolves outside `resolve(workspaceCwd)`.
     - Reject any argument referencing sensitive files (`.env`, `.env.*`, `id_rsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*secret*`, `*credential*`, `*token*`, `*password*`, `~/.ssh`, `~/.aws`, `~/.ask`) using a strict basename/segment check.
   - **Strict per-command allowlist:**
     - `ls`: allow standard listing flags (`-a`, `-l`, `-la`, `-al`, `-lh`, `-1`, `-R`, `-t`, `-S`, `-r`, `-h`, `-F`, `-d`, `--all`, `--almost-all`, `--human-readable`, `--classify`, `--color=...`) and safe paths.
     - `find`: allow read-only search predicates (`-maxdepth`, `-mindepth`, `-name`, `-iname`, `-path`, `-ipath`, `-type`, `-not`, `!`, `-o`, `-a`, `-and`, `-or`, `-prune`, `-print`, `-empty`, `-size`, `-mtime`, `-newer`); **explicitly forbid** `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint`, `-fprint0`, `-fprintf`, `-fls`.
     - `grep` / `rg`: allow read-only search flags (`-n`, `-i`, `-r`, `-R`, `-l`, `-c`, `-H`, `-h`, `-w`, `-F`, `-E`, `-v`, `-A`, `-B`, `-C`, `-m`, `--files`, `--glob`, `-g`, `-t`, `--type`, `--hidden`, `--no-heading`, `--line-number`, `--color=...`, `--`); **explicitly forbid** `--pre`, `--pre-glob`, `-z`/`--search-zip` filter tricks, `--files-from` outside workspace.
     - `git`: allow **only** read-only subcommands (`status`, `log`, `diff`, `show`, `rev-parse`, `ls-files`, `describe`, `blame`, `shortlog`, `branch` [only with no positional args and only listing flags `-a`/`--all`/`-r`/`--remotes`/`-v`/`-vv`/`--list`/`--show-current`], `tag` [only no args or `-l`/`--list`], `remote` [only no args or `-v`/`--verbose`]). **Strictly forbid** global write/exec flags (`-c`, `--config-env`, `--exec-path`, `--git-dir`, `--work-tree`, `--upload-pack`, `--ext-diff`, `--textconv`, `-o`, `--output`, `--output-indicator-*`) and any subcommand not in the list (`checkout`, `switch`, `reset`, `clean`, `commit`, `push`, `pull`, `fetch`, `merge`, `rebase`, `stash`, `config`, `gc`, `apply`, etc.).
     - `cat`, `head`, `tail` (forbid `-f`/`--follow`/`-F`), `wc`, `stat`, `file`, `pwd`, `tree`, `du`.
     - Any other executable -> return `false`.
3. **Integrate allowlist into `AcpDriver` (`packages/drivers/src/acp/index.ts`):**
   - Extract a helper `extractRawExecuteCommand(toolCall: JsonRpcRecord | null): string | undefined` that checks `rawInput` / `input` / `args` for `CommandLine`, `command`, `command_line`, `commandLine` (and falls back to `title` only when `kind === 'execute'` and `rawInput` is absent — never for OpenCode's bare `"shell"` title!).
   - In `handlePermissionRequest` (`input.securityMode === 'read-only'`):
     - If `toolKind === 'execute'` (or execute tool name) AND `rawCommand !== undefined` AND `isSafeReadOnlyShellCommand(rawCommand, input.cwd)` AND `allowOption !== undefined` -> call `selectOption(allowOption)` and return.
     - Otherwise keep existing fail-closed behavior (`selectOption(rejectOption)` + emit `needs_approval`).
   - In `handleSessionUpdate` (`input.securityMode === 'read-only'`):
     - When `isWriteOrExecuteAcpTool(effectiveKind, effectiveToolName, effectiveRawName)` is true:
       - Check whether it is an execute tool (`effectiveKind?.toLowerCase() === 'execute'` or shell tool name) AND `rawCommand` is explicitly present in `rawInput` (e.g. `agy` sends `rawInput.CommandLine` on the first `tool_call`) AND `isSafeReadOnlyShellCommand(rawCommand, input.cwd)` returns `true`.
       - If **yes**: allow the tool call to proceed normally (emit progress; do not terminate or emit `needs_approval`).
       - If **no** (missing command like OpenCode `pending` stub, non-allowlisted command, or any file edit/write/delete/move tool): fail closed immediately as before.
4. **Enrich spoken `READ_ONLY_WRITE_DENIED` feedback (`packages/core/src/jobs/index.ts` + `es.json`/`en.json`):**
   - Classify the blocked action from `job.errorMessage` / `job.lastToolName` into a safe, generic category (`command` vs `file` vs `generic`) — **never** speak raw commands, arguments, or file paths.
   - Update/add localized `readOnlyWriteDenied*` messages in `packages/core/src/voice/locales/{es,en}.json` so Alexa tells the user:
     - what category was blocked (e.g., *"El agente intentó ejecutar un comando en {workspace}, que está en solo lectura."* / *"The agent tried to run a command in {workspace}, which is read-only."* vs *"intentó modificar archivos"* / *"tried to modify files"*), and
     - how to switch: either *"Di: usa el proyecto {suggestion}, para trabajar con permisos de escritura."* when a writable workspace suggestion exists, or *"Cambia el modo de seguridad de este proyecto o usa otro proyecto con escritura."* when none exists.
5. **Update [AGENTS.md](../AGENTS.md):**
   - Update the "Read-only is per driver" bullet under Section 5 to reflect `opencode` 2.x `plan` session mode and the strict pre-execution read-only shell allowlist in `AcpDriver`.
6. **Tests:**
   - Dedicated unit test suite `packages/drivers/test/acp-readonly-commands.test.ts` with exhaustive positive cases (`ls -la /ws`, `find /ws -maxdepth 3 -not -path '*/.*'`, `git status`, `git log -n 5`, `rg pattern /ws`) and adversarial negative cases (`ls; rm -rf /`, `ls | sh`, `ls $(whoami)`, `find . -exec rm {} +`, `find . -delete`, `git -c core.fsmonitor=evil status`, `git checkout .`, `cat .env`, `cat ../outside`, `ls /etc`, `tail -f app.log`, `bash -c ls`, `FOO=1 ls`).
   - ACP driver tests simulating real `agy 1.6.4` `plan` mode (`tool_call` + `session/request_permission` for `ls -la` -> allowed; `rm -rf` -> denied fail-closed) and `opencode 2.6.7` `read-only` (`sessionMode: 'plan'` set on session; bare `shell` pending without command -> denied fail-closed).
   - `JobManager` tests verifying enriched `READ_ONLY_WRITE_DENIED` spoken output (command vs file category, with and without writable workspace suggestion, zero path/command leakage).

#### 4.3.2 Issue `#71` — Extract Sanitized Targets for OpenCode 2.x Two-Phase ACP Tool Calls (`write`, `edit`, `read`, `shell`)

**Empirical Probe Findings (exact `opencode v2.6.7 acp` payloads captured):**
```json
// Phase 1 — initial bare tool_call (locations empty, rawInput empty)
{
  "sessionUpdate": "tool_call",
  "toolCallId": "call_86ba54c63f424f15abca04b7",
  "name": "write",
  "title": "write",
  "kind": "edit",
  "status": "pending",
  "locations": [],
  "rawInput": {}
}
// Phase 2 — in_progress update carries the actual path
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_86ba54c63f424f15abca04b7",
  "status": "in_progress",
  "kind": "edit",
  "title": "write",
  "locations": [{ "path": "/tmp/aata-opencode-probe/notas.txt" }],
  "rawInput": { "path": "notas.txt", "content": "hola mundo\n" }
}
```
And for `shell` (`kind: "execute"`):
```json
// Phase 1 — locations contains cwd, no command yet
{
  "sessionUpdate": "tool_call",
  "toolCallId": "call_518275e46ddd4474a36e0955",
  "name": "shell",
  "title": "shell",
  "kind": "execute",
  "status": "pending",
  "locations": [{ "path": "/tmp/aata-opencode-probe" }],
  "rawInput": { "cwd": "/tmp/aata-opencode-probe" }
}
// Phase 2 — in_progress carries command AND still carries locations=[cwd]
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_518275e46ddd4474a36e0955",
  "status": "in_progress",
  "kind": "execute",
  "title": "ls -la",
  "locations": [{ "path": "/tmp/aata-opencode-probe" }],
  "rawInput": { "command": "ls -la", "cwd": "/tmp/aata-opencode-probe" }
}
```

**Requirements (both root-cause bugs must be fixed):**
1. **Fix 1 — Target precedence in `extractAcpToolCallInfo` (`packages/drivers/src/acp/index.ts:323-355`):**
   - For `kind === 'execute'` (or shell/command tool names), check `rawInputCommand` (`ACP_RAW_COMMAND_KEYS`) **before** `firstLocationPath` so `locations: [{ path: cwd }]` never overrides `rawInput.command` as a `'file'` target.
   - For `kind === 'execute'` when `rawInputCommand` is absent (such as OpenCode's Phase 1 `status: "pending"` with `rawInput: { cwd }`), do **not** treat `locations[0].path` as a `'file'` target if it matches `rawInput.cwd` or `workspaceCwd` (leave `target` undefined until the real command arrives).
   - Expand `rawInput` file path extraction keys to include `filepath`, `file`, `target_file`, `TargetFile`, `AbsolutePath` alongside `file_path`, `filePath`, `Path`, `path`.
2. **Fix 2 — Two-phase target enrichment in `handleSessionUpdate` (`packages/drivers/src/acp/index.ts:1239-1265`):**
   - Do **not** drop a `tool_call_update` when it enriches target metadata for an existing `toolCallId`:
     - Specifically, if `(previous.target === undefined && effectiveTarget !== undefined)` OR `(previous.targetKind !== 'command' && effectiveTargetKind === 'command')`, allow the `progress` event to be emitted with the sanitized `effectiveTarget` and `effectiveTargetKind` (and updated `summary`), **without** double-incrementing `tool_call_count` in SQLite.
   - To keep `tool_call_count` exact (1 per distinct `toolCallId`):
     - Add optional `isUpdate?: boolean` to the `progress` variant of `NormalizedEvent` (`packages/core/src/contracts/index.ts`).
     - In `AcpDriver`, when emitting a target-enrichment update for an already-emitted `toolCallId` (`previous.emittedCount > 0`), set `isUpdate: true` and keep `saveState(previous.emittedCount)`.
     - In `JobManager` (`packages/core/src/jobs/index.ts:1324`) and `SqliteStore`, when `event.isUpdate === true`, update `progress_summary`, `last_tool_name`, `last_progress_target`, and `last_progress_target_kind` **without** incrementing `tool_call_count` (preserving the "at most once per distinct toolCallId" invariant).
3. **Preserve fail-closed sanitization:** sensitive filenames (e.g. `.env`, `id_ed25519`) in `tool_call_update` must still resolve to `target: undefined` via `sanitizeProgressTarget`.
4. **Tests:**
   - Driver tests in `packages/drivers/test/acp.test.ts` using the exact two-phase `opencode v2.6.7` fixtures above for `write` (`notas.txt` -> `target: "notas.txt"`, `targetKind: "file"`), `edit` (`notas.txt`), `read` (`hello.txt`), `shell` (`ls -la` -> `target: "ls"`, `targetKind: "command"`, NOT cwd basename), and `.env` (sanitized to `undefined`).
   - `JobManager` test confirming `tool_call_count` stays `1` while `last_progress_target` becomes `"notas.txt"` and `last_progress_target_kind` becomes `"file"`.

---

### Track 4 — ASK Skill Publisher (`#63`, `#68`)

#### 4.4.1 Issue `#63` — Remove Unsupported `--vendor-id` from `ask smapi list-skills-for-vendor`

**Problem:**
`AskCliSkillPublisher.listSkills` (`packages/alexa-skill/src/publisher/ask-cli.ts:540`) passes `--vendor-id <vendorId>` to `ask smapi list-skills-for-vendor`, which `ask-cli v2.30.7` rejects with `error: unknown option '--vendor-id'`. `tests/fixtures/fake-ask.mjs` failed to catch it because it accepted `--vendor-id`.

**Requirements:**
1. In `packages/alexa-skill/src/publisher/ask-cli.ts`:
   - Build `const args = ['list-skills-for-vendor']` (keeping `--next-token` for pagination and `--profile` appended by `runSmapiJson`; do **not** pass `--vendor-id`).
   - Keep `listSkills(vendorId?: string)` signature backward-compatible with `AlexaSkillPublisher` callers (`vendorId` ignored for SMAPI args since `ask-cli` infers it from the active profile).
2. In `tests/fixtures/fake-ask.mjs`:
   - In the `list-skills-for-vendor` case, fail with `error: unknown option '--vendor-id'` whenever `args.includes('--vendor-id')` (matching the existing guard on `create-skill-for-vendor`).
3. Update publisher and CLI tests (`packages/alexa-skill/test/`, `packages/cli/test/skill.test.ts`) to assert `--vendor-id` is never passed to `list-skills-for-vendor`.

#### 4.4.2 Issue `#68` — Detect Interaction Model Drift in `aata skill status`

**Problem:**
`aata skill status` calls `ask smapi get-interaction-model` via `getInteractionModelInvocationName` and discards everything except `invocationName`, so stale remote models missing new intents (e.g., `AMAZON.YesIntent`, `AMAZON.NoIntent`) or missing samples report `inSync: true`.

**Requirements:**
1. **Publisher contract (`packages/alexa-skill/src/publisher/contracts.ts`, `ask-cli.ts`):**
   - Add a typed representation of the parsed `languageModel` (e.g., `RemoteLanguageModel` with `invocationName?: string`, `intents: Array<{ name: string; slots?: Array<{ name: string; type: string }>; samples?: string[] }>`, `types?: Array<{ name: string; values?: unknown[] }>`).
   - Add optional `getInteractionModel?(skillId: string, locale: SupportedLocale): Promise<RemoteLanguageModel | undefined>` on `AlexaSkillPublisher` and implement it in `AskCliSkillPublisher` (reusing the exact same `ask smapi get-interaction-model` invocation; `getInteractionModelInvocationName` can delegate to it so no extra SMAPI calls are made).
2. **Canonical normalization & diff helper (new or inside `packages/alexa-skill/src/publisher/orchestrator.ts`):**
   - Normalize both local projected `interactionModels/custom/<locale>.json` (`languageModel`) and remote `RemoteLanguageModel` to canonical form:
     - `intents`: sorted by `name`. For each intent:
       - `name`: exact string
       - `slots`: sorted by `name` as `{ name, type }` (omitted/empty treated as `[]`)
       - `samples`: trimmed, deduplicated, sorted strings (omitted/empty treated as `[]` so Amazon omitting `samples: []` on built-in `AMAZON.*` intents does not cause false drift!)
     - `types`: sorted by `name`, with normalized sorted values (omitted/empty treated as `[]`).
     - Exclude Amazon-managed metadata (`version`, `description`, `dialog`, `prompts`, `_links`, timestamps) and compare `invocationName` separately (preserving the existing `invocationName` drift item).
   - Compare canonical `intents` + `types` between remote and local for each enabled locale present in the manifest.
   - When differences exist, push a `SkillDriftItem` with `kind: 'interactionModel'`, `locale`, and a human-readable summary naming missing/extra intents, slot mismatches, or sample count changes (e.g. `Interaction model for es-US is out of sync (missing intents: AMAZON.YesIntent, AMAZON.NoIntent; AskAgentIntent samples: 4 remote vs 16 local); run "aata skill deploy" to update it.`).
   - Note: build local interaction models cleanly even if `input.settings.endpointUrl` is temporarily missing/placeholder (only `skill.json` needs the endpoint; interaction model projection only depends on locales & invocation names).
3. **Fallback compatibility:** if a custom test mock only implements `getInteractionModelInvocationName` and not `getInteractionModel`, preserve existing behavior gracefully without throwing.
4. **Fake ASK & Tests:**
   - Update `tests/fixtures/fake-ask.mjs` to store uploaded interaction models on `set-interaction-model` and return the full `interactionModel.languageModel` on `get-interaction-model`.
   - Add unit tests in `packages/alexa-skill/test/` covering:
     - Remote model matches local canonical projection (including when Amazon omits `samples: []` on built-in intents or reorders samples/intents) -> `inSync: true`, no `interactionModel` drift.
     - Remote model is missing `AMAZON.YesIntent`/`AMAZON.NoIntent` or has stale `AskAgentIntent` sample count -> `inSync: false` with clear `kind: 'interactionModel'` drift item.
     - Remote model differs in slot type or custom `types` -> drift detected.

---

### Track 5 — CLI & Bridge Diagnostics Polish (`#69`, `#73`, `#74`, `#75`, `#76`)

#### 4.5.1 Issue `#69` — Honor Global `--dry-run` Across All `aata echo` Commands

**Problem:**
In `packages/cli/src/commands/echo.ts`, `runEchoSpeak`, `runEchoCommand`, and `runEchoAsk` ignore `--dry-run` and execute live `alexacli` commands on the physical Echo. `runEchoBind` calls `provider.listDevices()` before `runEditableMutation` checks `dryRun`.

**Requirements:**
1. **`runEchoSpeak` (`--dry-run`):** after validating `text`, loading config, and resolving `announce` / `device` (returning `ECHO_TEXT_REQUIRED` / `ECHO_DEVICE_REQUIRED` if invalid), if `ctx.options.dryRun === true`:
   - Do **not** invoke `providerFor(config).speak(...)`.
   - Return `status: 'planned'`, `changed: false`, `actions: [announce ? 'Announce text on all Echo devices' : \`Speak text on ${device}\`]`, `data: { planned: true, text, announce, device: announce ? null : device }` with clear human plan line.
2. **`runEchoCommand` (`--dry-run`):** after validating `text`, loading config, and resolving `device`, if `ctx.options.dryRun === true`:
   - Do **not** invoke `providerFor(config).command(...)`.
   - Return `status: 'planned'`, `changed: false`, `actions`, `data: { planned: true, text, device: device ?? null }`.
3. **`runEchoAsk` (`--dry-run`):** same as `runEchoCommand` — do **not** invoke `providerFor(config).ask(...)`, return `status: 'planned'`, `changed: false`, `data: { planned: true, text, device: device ?? null }`.
4. **`runEchoBind` (`--dry-run`):**
   - Allow read-only `config.json` / `setup.json` load and read-only local SQLite lookup for `observedDeviceId` when `--ask-device-id` is omitted.
   - When `ctx.options.dryRun === true`, do **not** call `providerFor(config, options).listDevices()` and do **not** write files:
     - Require `--device <name>` (return `ECHO_DEVICE_REQUIRED` if missing).
     - Build the candidate mutation and pass through `runEditableMutation` (or emit `status: 'planned'`, `changed: false` directly) showing the planned binding `observedDeviceId -> device` without invoking `alexacli` or mutating `config.json`.
5. **Tests:** add CLI unit tests in `packages/cli/test/echo.test.ts` verifying `--dry-run --json` on `echo speak`, `echo command`, `echo ask`, and `echo bind` returns `status: 'planned'` and asserts the mock provider's `speak`/`command`/`ask`/`listDevices` methods are **never** called and `config.json` is untouched.

#### 4.5.2 Issue `#73` — Per-Skill `allowedUserIds` Warning on `skillId` Change & `setup pair` Hint on HTTP `403`

**Problem:**
Amazon generates a distinct `userId` per Alexa skill. Switching `skillId` while reusing `allowedUserIds` causes `POST /alexa` to fail closed with HTTP `403` and logs only `"reason":"userId is not allowed"`.

**Requirements:**
1. **`packages/cli/src/commands/skill.ts` (`runSkillDeploy`):**
   - Capture the previously configured `applicationId` and `allowedUserIds` before persisting the deployment.
   - When `state.mode === 'config'`, `previousSkillId !== undefined && previousSkillId !== result.skillId`, and `allowedUserIds.length > 0`:
     - Add a clear warning line to `humanLines`: `Warning: Alexa userIds are unique per skill. Your existing allowedUserIds were paired with a different skill and will be rejected (HTTP 403) until you re-pair.`
     - Prepend a `nextSteps` step using `formatAataCommand`:
       - `Re-pair your Alexa userId for the new skill: run "${formatAataCommand('setup pair --timeout 180', context.paths.configPath)}" and add it with "${formatAataCommand('security users add <userId>', context.paths.configPath)}".`
     - Include `rePairRecommended: true` in `data`.
   - Apply the same check in `runSkillConfigure` when `--skill-id` changes an existing `applicationId` while `allowedUserIds` is non-empty.
2. **`packages/bridge-server/src/app.ts` (`POST /alexa`):**
   - Keep HTTP `403` fail-closed response unchanged.
   - When `!verification.ok && verification.reason === 'userId is not allowed'`, include `hint: 'Alexa userIds are per-skill. Run "aata setup pair" to capture the userId for the active skill and add it to alexa.allowedUserIds.'` in the `request.log.warn(...)` structured payload. Never log raw `userId` values.
3. **Tests:**
   - CLI test in `packages/cli/test/skill.test.ts` verifying the warning, `rePairRecommended: true`, and `--config`-propagated `setup pair` hint when `skillId` changes with existing `allowedUserIds` (and verifying no warning when `skillId` is unchanged).
   - Bridge server test in `packages/bridge-server/test/bridge-server.test.ts` verifying HTTP `403` and the warning log hint on disallowed `userId` without leaking the raw `userId`.

#### 4.5.3 Issue `#74` — Propagate `--config` Path in `nextSteps` Restart Hints

**Problem:**
`security users add`, `security users remove`, `security mode`, `security pin`, `echo bind`, and `echo setup` emit literal `"Restart 'aata start' ..."` without `--config <path>` when invoked with a custom `--config`.

**Requirements:**
1. In `packages/cli/src/commands/common.ts`:
   - Update `restartNextSteps(extra: readonly string[] = [], configPath?: string): string[]` to format `"Restart '${formatAataCommand('start', configPath)}' for changes to take effect."` (preserving exact existing wording when `configPath` is omitted or default so no existing snapshot/string assertions break).
2. Pass `context.paths.configPath` to `restartNextSteps` across `packages/cli/src/commands/security.ts` (`runSecurityUsersAdd`, `runSecurityUsersRemove`, `runSecurityMode`, `runSecurityPin`) and use `formatAataCommand('start', ctx.paths.configPath)` in `packages/cli/src/commands/echo.ts` (`runEchoBind`, `runEchoSetup`).
3. Audit other CLI commands calling `restartNextSteps()` and pass `context.paths.configPath` consistently where available.
4. **Tests:** unit tests in `packages/cli/test/security.test.ts` and `packages/cli/test/echo.test.ts` verifying `--config /custom/path/config.json` appears in `nextSteps` for `security users add` and `echo bind` (and is omitted for the default config path).

#### 4.5.4 Issue `#75` — Report Skipped `aata doctor` Checks with `status: 'skip'` When Config Is Invalid

**Problem:**
When `config` is missing or invalid in `aata doctor --json`, 8 downstream checks are emitted with `status: "fail"` and `detail: "Skipped: config is missing or invalid"`, producing `"Doctor found 9 failing check(s)"` when only `config` actually failed.

**Requirements:**
1. Extend `DoctorStatus` in `packages/cli/src/commands/doctor.ts` to `'pass' | 'warn' | 'fail' | 'skip'`.
2. When `config === undefined`, emit the 8 downstream checks (`security:signature-bypass`, `security:allowlist`, `security:local-api-loopback`, `security:confirm-write`, `sqlite`, `outbound:alexa`, `notifications`, `drivers`) with `status: 'skip'` and `detail: 'Skipped: config is missing or invalid'`.
3. `report.ok` remains `checks.every((check) => check.status !== 'fail')` (`false` when `config` fails, exit code remains `1`).
4. Human output prints `[SKIP] <name>: Skipped: config is missing or invalid`.
5. JSON error summary (`failing = report.checks.filter((check) => check.status === 'fail')`) now accurately reports `"Doctor found 1 failing check(s): config."` (or `2` if `node-runtime` also failed).
6. Update `packages/cli/test/doctor.test.ts` to assert `status: 'skip'` on downstream checks, exit code `1`, `ok: false`, and accurate failure count.

#### 4.5.5 Issue `#76` — Trim Unrelated Parent `setup` Options from `aata setup pair --help`

**Problem:**
Because `program.configureHelp({ showGlobalOptions: true })` is set on the root Commander instance in `packages/cli/src/index.ts:177`, Commander treats all options of parent command `setup` (`--agent`, `--locale`, `--workspace`, `--pin`, `--deploy-skill`, `--invocation`, `--create-directory`, etc.) as "Global Options" of `aata setup pair --help`.

**Requirements:**
1. In `packages/cli/src/index.ts`, configure help on `setup`'s subcommands (`pair`, and `status`) — e.g., via `configureHelp({ showGlobalOptions: true, visibleGlobalOptions: (cmd) => ... })` — so `aata setup pair --help` displays:
   - `Options:` `--application-id <id>`, `--port <n>`, `--timeout <seconds>`, `-h, --help`
   - `Global Options:` **only** root program options (`-c, --config <path>`, `--dry-run`, `--json`, `--yes`, `--accessible`)
   - None of `setup`'s unrelated options (`--agent`, `--locale`, `--workspace`, `--pin`, `--deploy-skill`, `--invocation`, `--create-directory`, `--resume`, `--user-id`, `--mode`, `--endpoint-url`, `--ssl-cert`, `--default-*`).
2. Keep existing `aata setup --help` and `aata setup init --help` behavior intact (verify `setup pair --application-id ...` still works both before and after `pair`).
3. Add a CLI help regression test in `packages/cli/test/` asserting `buildProgram()` help output for `setup pair` includes `--application-id`, `--port`, `--timeout`, `--config`, `--json`, `--dry-run`, `--yes`, `--accessible` and excludes `--agent`, `--workspace`, `--pin`, `--deploy-skill`.

---

## 5. Verification Gates

Before merging any track or opening the PR, run all mandatory workspace verification commands from the repository root:

```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test
```

Every test in the suite must pass completely offline with zero leaked child processes or timers.
