# Engineering Specification — ACP Replay Isolation & Read-Only Workspace UX

**Status:** Implemented (historical fix specification for #17/#18; landed in PR [#19](https://github.com/Migueaali12/any-agent-to-alexa/pull/19))
**Source of Truth:** [AGENTS.md](../AGENTS.md) · [SPEC-phase1.md](./SPEC-phase1.md) · [SPEC-phase2.md](./SPEC-phase2.md) · [SPEC-phase2-gaps.md](./SPEC-phase2-gaps.md)  
**Target Issues:** [#17](https://github.com/Migueaali12/any-agent-to-alexa/issues/17) · [#18](https://github.com/Migueaali12/any-agent-to-alexa/issues/18)

This specification defines the implementation and offline verification for two independent post-Phase-2 fixes:

1. **Issue #18:** prevent ACP `session/load` history replay from contaminating the new turn's answer, progress narration, and tool count.
2. **Issue #17:** replace the generic `READ_ONLY_WRITE_DENIED` speech with workspace-aware guidance and, when appropriate, a deterministic suggestion to switch to another writable workspace.

Implement **#18 first**, then **#17**. The two work items share no runtime contract and must remain independently testable.

---

## 1. Locked Decisions & Scope

All invariants from `AGENTS.md` remain in force: strict package DAG, no new runtime dependencies, `shell: false` for subprocesses, fail-closed security, and offline tests without an Echo or paid APIs.

### 1.1 Issue #18 — Minimal Turn-Boundary Fix

- Use the approved **`promptStarted` turn-boundary flag** in `AcpDriver`.
- Ignore replayed assistant messages and tool-call updates received before the new `session/prompt` begins.
- Clear the accumulated assistant text immediately before starting the new prompt.
- Preserve the existing preference for `session/resume` when the agent advertises `sessionCapabilities.resume === true`; use `session/load` only under the current fallback rules.
- Do **not** add `messageId`/turn correlation, protocol dialect changes, or a new ACP persistence layer. The observed OpenCode 2.4.3 replay arrives before the `session/load` response and is covered by the flag.

### 1.2 Issue #17 — Speech and Suggestion Only

- Change only spoken guidance for a failed job whose persisted `errorCode` is `READ_ONLY_WRITE_DENIED`.
- Keep `READ_ONLY_WRITE_DENIED`, `read-only`, `confirm-write`, `auto`, PIN behavior, driver guards, and fail-closed semantics unchanged.
- Never switch workspace automatically, retry/resume the failed job automatically, or change permissions from Alexa.
- Suggest only the existing voice action (`use project ...` / `usa el proyecto ...`). The current `SwitchContextIntent` interaction models already support this phrase; no Alexa model changes are required.
- Compute suggestions from the **failed job's** `agentId` and `workspaceId`, not from the user's currently active context.
- Resolve suggestions at speech time from current configuration. Do not persist suggestion snapshots and do not add SQLite columns or migrations.
- Never speak a workspace filesystem path. Use only configured `displayName`/`aliases` values.

### 1.3 Current-Code Clarification: Workspace Enablement

The current `WorkspaceConfigSchema` has **no `enabled` property**; only agents can be disabled. This specification does **not** introduce workspace enable/disable lifecycle behavior or change router semantics. Consequently, the validated configuration cannot contain a disabled-workspace candidate to filter.

Do not add a speculative `workspaces.*.enabled` field as part of this fix. If workspace enablement is introduced by a separate feature later, its implementation must also exclude disabled workspaces from this suggestion selector.

### 1.4 Explicitly Out of Scope

- `any-agent-alexa set-security` or any other policy-editing CLI.
- Changing security modes by voice, with or without a PIN.
- The `aata` executable alias, `npx aata setup`, interactive onboarding, or dynamic Alexa invocation names.
- Automatic workspace selection or permission escalation after a denial.
- Treating a failed read-only job as a pending `confirm-write` approval.
- Changes to `packages/alexa-skill`, `packages/bridge-server`, `packages/cli`, interaction models, or SQLite schema.

---

## 2. Issue #18 — ACP `session/load` Replay Isolation

### 2.1 Root Cause

When an existing session is resumed through `session/load`, ACP agents may replay prior history as ordinary `session/update` notifications. `AcpDriver.handleSessionUpdate()` currently handles those updates exactly like updates from the new turn:

- Replayed `agent_message_chunk` / `agent_message` text is appended to `accumulatedText`.
- Replayed `tool_call` / `tool_call_update` updates can emit `progress`, alter tool-call state, or trigger the read-only guard.
- The final `completed.rawText` can therefore contain the previous answer followed by the new answer.

### 2.2 Required Driver Changes

Modify only `packages/drivers/src/acp/index.ts` unless a test-support import is strictly necessary.

In `AcpDriver.startRun()`, next to the existing per-run state (`accumulatedText`, `toolCalls`, etc.), add:

```ts
let promptStarted = false;
```

#### A. Filter Replayed Assistant Messages

At the start of the existing branch for:

```ts
updateType === "agent_message_chunk" || updateType === "agent_message"
```

return immediately when `promptStarted === false`, before changing `accumulatedText` or running `isHermesNoProvider()`:

```ts
if (!promptStarted) {
  return;
}
```

This prevents both historical answer contamination and historical provider notices from failing the new turn.

#### B. Filter Replayed Tool Calls

At the start of the existing branch for:

```ts
updateType === "tool_call" || updateType === "tool_call_update"
```

return immediately when `promptStarted === false`, before extracting/merging tool state, enforcing the read-only guard, or emitting progress:

```ts
if (!promptStarted) {
  return;
}
```

This guarantees that replayed tools do not increment downstream `jobs.tool_call_count`, affect progress narration, or deny the new turn by replaying an old write/execute call.

Leave unrelated update types, including `session_info_update`, under their existing behavior. Do not gate `session/request_permission` on this flag.

#### C. Start a Clean Turn Immediately Before `session/prompt`

In `runProtocol()`, after session creation/resume/loading and after the existing `settled || cancelled || sessionId === undefined` guard, but **immediately before** constructing/awaiting the `session/prompt` request, add:

```ts
accumulatedText = "";
promptStarted = true;
```

The assignment to `promptStarted` must happen before sending `session/prompt`, because prompt notifications can arrive before its JSON-RPC response.

Do not change cancellation, `settled`, completion, stop-reason, error, permission, or process cleanup behavior.

### 2.3 Expected Behavior by Session Path

| Session path | Required behavior |
|---|---|
| `session/new` | Existing behavior remains unchanged; new-turn messages/tools are accepted after prompt start. |
| `session/resume` | Remains preferred when advertised; no history replay is accumulated before the new prompt. |
| `session/load` | History replay before the load response is ignored; only new-turn text and tools are emitted. |
| Load failure followed by `session/new` | Existing other-folder/fresh-session recovery remains unchanged; accumulated text is still reset before prompt. |

---

## 3. Issue #18 — Offline Regression Fixture & Tests

### 3.1 Extend `packages/drivers/test/fixtures/acp-mock.mjs`

Add an opt-in replay mode activated only by:

```text
ACP_MOCK_REPLAY=1
```

The default fixture behavior must remain byte-for-byte compatible in spirit with existing tests.

In replay mode:

1. `initialize` advertises `agentCapabilities.loadSession: true` but **does not** advertise `sessionCapabilities.resume: true` (use `{ sessionCapabilities: {} }` or omit that object in replay mode).
2. On `session/load`, set the active session ID as today, then emit the following notifications **before responding to the load request**:
   - An `agent_message_chunk` containing a unique sentinel such as `OLD_RESPONSE_MUST_NOT_APPEAR`.
   - A `tool_call` with a unique ID such as `replayed-tool`, `kind: "search"`, and a unique summary such as `REPLAYED_TOOL_MUST_NOT_APPEAR`.
3. Respond to `session/load` with `{}` and process the following new prompt normally.

Use `search` for the replayed tool so the regression specifically measures replay filtering rather than intentionally exercising the read-only write guard.

Outside replay mode, continue advertising `{ sessionCapabilities: { resume: true } }` so the existing resume test still covers `session/resume`.

### 3.2 Add a Regression Test in `packages/drivers/test/acp.test.ts`

Start `AcpDriver` directly with:

- `externalSessionId: "existing-session"`.
- A prompt that uses the fixture's normal new-turn path (not the existing `resume` shortcut), so it emits one normal `tool-0` progress event and `Hello from ACP`.
- Driver config `{ command: fixture, initTimeoutMs: 3000, env: { ACP_MOCK_REPLAY: "1" } }`.

Wait for a terminal event and assert:

- Exactly one `completed` event exists and its `rawText` is exactly `Hello from ACP`.
- `completed.rawText` does not contain `OLD_RESPONSE_MUST_NOT_APPEAR`.
- Exactly one `progress` event exists and it is the new turn's normal `Searching` / `search` event.
- No event payload contains either replay sentinel.
- No `needs_approval` event is emitted by the replay.
- No new `session_bound` event is emitted for the loaded existing session.

The single new-turn `progress` assertion is the driver-level guarantee that `JobManager.incrementJobToolProgress()` will count one tool rather than replayed + new tools.

All existing ACP and OpenCode ACP tests must remain unchanged in behavior and continue passing.

---

## 4. Issue #17 — Writable Workspace Suggestion Selector

### 4.1 Add a Pure Helper in `packages/core/src/policy/index.ts`

Export the following types/function (they are already re-exported by `packages/core/src/index.ts` through `export * from "./policy/index.js"`):

```ts
export interface WritableWorkspaceSuggestion {
  id: string;
  spokenName: string;
}

export function suggestWritableWorkspace(
  config: BridgeConfig,
  agentId: string,
  currentWorkspaceId: string | null
): WritableWorkspaceSuggestion | null;
```

The helper must be synchronous, deterministic, free of filesystem/network/SQLite access, and must use `resolveEffectiveSecurityMode(config, agentId, candidateId)` so its policy precedence is identical to execution.

### 4.2 Candidate Filtering

Iterate `Object.entries(config.workspaces)` and retain only candidates that satisfy all rules:

1. `candidateId !== currentWorkspaceId`.
2. `resolveEffectiveSecurityMode(config, agentId, candidateId) !== "read-only"`.

The only currently possible writable modes are `confirm-write` and `auto`. Do not inspect or infer writability from the workspace path, query text, job result, or whether a PIN is configured.

Build `spokenName` as:

1. The first configured alias whose trimmed value is non-empty, trimmed for speech.
2. Otherwise the trimmed `displayName`.

Never use the workspace `path` as a spoken-name fallback.

### 4.3 Deterministic Ranking

Sort eligible candidates by these keys, in order:

1. **Security mode preference:** `confirm-write` before `auto`.
2. **Path relationship:** a candidate whose configured path is equal to, an ancestor of, or a descendant of the current workspace path ranks before unrelated paths. If `currentWorkspaceId === null` or the current workspace no longer exists, all candidates have the same relationship rank.
3. **Configuration order:** preserve the original `Object.entries(config.workspaces)` index as the final stable tie-breaker.

Return the first candidate after sorting, or `null` when there are no candidates.

#### Path-Relationship Rule

Use `node:path` utilities (`resolve`, `relative`, `isAbsolute`, `sep`) without touching the filesystem. Define `isWithin(parent, child)` using the relative path from `resolve(parent)` to `resolve(child)`:

- `relative === ""` means related/equal.
- A path outside the parent is `relative === ".."`, starts with `..${sep}`, or is absolute.
- Anything else is inside the parent.

Paths are related when `isWithin(current, candidate) || isWithin(candidate, current)`. Do not use raw string-prefix comparisons (`/repo/app2` is not inside `/repo/app`).

### 4.4 Pure Selector Tests

Extend `packages/core/test/policy.test.ts` (or add a focused policy test file) to verify:

- The current workspace is excluded.
- Candidates resolving to `read-only` through workspace override, agent setting, or default are excluded.
- `confirm-write` wins over `auto`, even when `auto` appears first in configuration order.
- With equal security modes, an ancestor/descendant path wins over an unrelated path.
- With equal mode and relationship ranks, configuration order wins.
- The first non-empty alias is returned as `spokenName`; `displayName` is the fallback.
- `null` is returned when there is no eligible alternative.
- A null/missing current workspace does not throw and falls back to mode + configuration-order ranking.

---

## 5. Issue #17 — Contextual Read-Only Speech

### 5.1 Voice Catalog Keys

Add these keys under `messages` in both existing catalogs. Hierarchical locale fallback already covers `es-ES`, `es-MX`, and `es-US` through the `es` catalog; do not create locale-specific duplicates.

`packages/core/src/voice/locales/es.json`:

```json
"readOnlyWriteDeniedWorkspace": "El workspace {workspace} está configurado en solo lectura.",
"readOnlyWriteDeniedSuggestWorkspace": "El workspace {workspace} está configurado en solo lectura. Di: usa el proyecto {suggestion}, para trabajar con permisos de escritura."
```

`packages/core/src/voice/locales/en.json`:

```json
"readOnlyWriteDeniedWorkspace": "The workspace {workspace} is configured as read-only.",
"readOnlyWriteDeniedSuggestWorkspace": "The workspace {workspace} is configured as read-only. Say: use project {suggestion}, to work with write permissions."
```

Keep the existing `readOnlyWriteDenied` message unchanged as the no-context fallback.

### 5.2 Job-Aware Speech in `JobManager`

In `packages/core/src/jobs/index.ts`, keep the existing free `errorSpeech(locale, code)` helper for non-job routing/driver errors. Add a private job-aware helper, for example:

```ts
private readOnlyDeniedSpeech(job: JobRecord, locale: string): string;
```

Its behavior must be:

1. If `job.workspaceId === null`, return the existing generic `message(locale, "readOnlyWriteDenied")`.
2. If the referenced workspace no longer exists in current config, return the same generic fallback.
3. Resolve the current workspace's spoken name from its configured `displayName`; never substitute its path.
4. Call `suggestWritableWorkspace(this.config, job.agentId, job.workspaceId)`.
5. If a suggestion exists, return `readOnlyWriteDeniedSuggestWorkspace` with `{ workspace, suggestion }`.
6. Otherwise return `readOnlyWriteDeniedWorkspace` with `{ workspace }`.

Optionally add a small private `jobErrorSpeech(...)` wrapper to avoid duplicating the `READ_ONLY_WRITE_DENIED` check. All other error messages and fallback codes must remain exactly as before.

### 5.3 Required Call Sites

Apply the job-aware behavior at every existing path that speaks a failed job:

1. **`resultFromJob()`** — covers the synchronous `ask()` result and approval wait result when the failure settles inside the sync budget.
2. **`getStatus()`**, `job.status === "failed"` branch — covers `StatusIntent` and contextual launch status.
3. **`getResult()`**, terminal failed branch — covers `ResultIntent` after the original Alexa turn has ended.

Do not change successful, cancelled, queued/running, or `needs_approval` speech.

### 5.4 Speech Safety & Semantics

- The persisted `jobs.error_code` remains exactly `READ_ONLY_WRITE_DENIED`; only `speechText` changes.
- Use the failed job's original agent/workspace even if the user switches active context before asking for status/result.
- Do not include `workspace.path`, `cwd`, raw driver errors, tool summaries, or absolute paths in this speech.
- The suggestion is an instruction for a subsequent explicit user turn; it does not mutate router context at generation time.
- A `confirm-write` suggestion does not bypass its PIN gate. PIN setup and policy editing remain separate concerns.

---

## 6. Issue #17 — JobManager Test Requirements

Add focused tests in `packages/core/test/job-manager.test.ts` or a new `read-only-speech.test.ts` using the existing fake driver/store patterns.

Cover at minimum:

1. **Spanish synchronous failure with alternative:** a failed `READ_ONLY_WRITE_DENIED` job in `lab` with an eligible `dev`/`confirm-write` alternative returns the exact Spanish suggestion and the literal command `usa el proyecto dev`.
2. **English equivalent:** the same scenario in `en-US` returns the exact English suggestion and `use project dev`.
3. **No writable alternative:** returns only `readOnlyWriteDeniedWorkspace`, with no suggestion phrase.
4. **Ranking integration:** when both `auto` and `confirm-write` alternatives exist, the spoken suggestion selects `confirm-write`.
5. **Exclusions:** the current workspace and all alternatives resolving to `read-only` are never suggested.
6. **No path leakage:** speech contains neither the current nor candidate workspace filesystem path.
7. **No workspace context:** a failed job with `workspaceId === null` preserves the existing generic `readOnlyWriteDenied` text.
8. **Missing workspace config:** a persisted job referencing a removed workspace also uses the generic fallback.
9. **Alias behavior:** the suggested command uses the first non-empty alias; without aliases it uses `displayName`.
10. **Status/result consistency:** after the failure, both `getStatus()` and `getResult()` return the same workspace-aware suggestion as the synchronous `ask()` result.
11. **Other failures unchanged:** an unrelated error code does not acquire workspace/suggestion text.

Tests should inspect returned `speechText` and persisted job state; no physical Echo test is required.

---

## 7. File-Level Implementation Checklist

### `@any-agent-alexa/drivers`

- `packages/drivers/src/acp/index.ts`
  - Add `promptStarted` and the two pre-prompt replay filters.
  - Reset `accumulatedText` and open the turn immediately before `session/prompt`.
- `packages/drivers/test/fixtures/acp-mock.mjs`
  - Add opt-in `ACP_MOCK_REPLAY=1`, load-only capabilities, and pre-load-response replay notifications.
- `packages/drivers/test/acp.test.ts`
  - Add the replay regression test while preserving existing new/resume/load coverage.

### `@any-agent-alexa/core`

- `packages/core/src/policy/index.ts`
  - Add the pure writable-workspace suggestion selector and path-aware deterministic ranking.
- `packages/core/src/jobs/index.ts`
  - Add job-aware read-only denial speech and wire all three failed-job speech paths.
- `packages/core/src/voice/locales/es.json`
- `packages/core/src/voice/locales/en.json`
  - Add the two message keys to each catalog.
- `packages/core/test/policy.test.ts` (or focused new policy test)
- `packages/core/test/job-manager.test.ts` (or focused new read-only speech test)
  - Add selector and end-to-end core speech regressions.

No other package should require source changes.

---

## 8. Verification & Definition of Done

Run from the repository root:

```bash
pnpm clean
pnpm build
pnpm typecheck
pnpm test
```

All existing and new tests must pass offline.

### Issue #18 Acceptance

- [ ] `session/load` replay never appears in `completed.rawText`.
- [ ] Replayed tools emit no `progress`, no `needs_approval`, and no downstream tool-count increments.
- [ ] Only text/tools associated with the new prompt are accumulated.
- [ ] `session/new`, `session/resume`, and `session/load` behavior remains operational.
- [ ] `session/resume` remains preferred when advertised.
- [ ] The opt-in fixture reproduces the bug on the unfixed driver and proves the fix.

### Issue #17 Acceptance

- [ ] A workspace-associated `READ_ONLY_WRITE_DENIED` names the workspace and states that it is read-only.
- [ ] An eligible workspace for the same agent produces the exact `usa el proyecto <alias>` / `use project <alias>` instruction.
- [ ] No eligible alternative produces only the workspace read-only notice.
- [ ] Selection honors `resolveEffectiveSecurityMode()`, prefers `confirm-write` over `auto`, then path relationship, then configuration order.
- [ ] Current and read-only workspaces are never suggested.
- [ ] No filesystem path appears in speech.
- [ ] Missing workspace context preserves the original generic fallback.
- [ ] `ask()`, `getStatus()`, and `getResult()` all expose the improved speech.
- [ ] No security policy, persisted error code, SQLite schema, PIN flow, or active context is changed.

### Regression Safety

- [ ] Full build and typecheck are clean.
- [ ] Full existing test suite plus new regressions passes.
- [ ] No new runtime dependency was introduced.
- [ ] No changes were made to out-of-scope CLI, onboarding, Alexa models, or security-mode administration.
