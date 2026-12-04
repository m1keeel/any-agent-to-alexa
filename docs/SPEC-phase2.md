# Phase 2 Engineering Specification — `any-agent-to-alexa`

**Status:** Implemented (historical Phase 2 baseline; current state in [AGENTS.md](../AGENTS.md))
**Source of Truth:** [AGENTS.md](../AGENTS.md) · [SPEC-phase1.md](./SPEC-phase1.md)  
**Target Phase:** Phase 2 (Full Multi-Agent Drivers, Verbal PIN Gate, Live Progress Narration & Level-1 VoiceFormatter)

This specification defines the exact TypeScript contracts, configuration extensions, SQLite schema migration (v2), security/PIN verification flows, new drivers (`codex`, `hermes`, `http-agent`), live tool-progress narration (both localized status narration and Alexa Progressive Response API), optional Level-1 LLM `VoiceFormatter`, loopback Admin API endpoints, CLI commands (`set-pin`), and offline test requirements to implement **Phase 2** of `any-agent-to-alexa`.

---

## 1. Locked Architectural Decisions (Phase 2)

All Phase 1 baseline invariants remain in force. In addition, the following Phase 2 decisions are locked:

1. **Strict DAG Preservation:**
   - `@any-agent-alexa/core` MUST ONLY depend on `zod` and Node.js built-ins (`node:*`, global `fetch`).
   - `@any-agent-alexa/drivers` MUST ONLY depend on `@any-agent-alexa/core`, `zod`, and Node.js built-ins.
   - `@any-agent-alexa/alexa-skill` MUST ONLY depend on `@any-agent-alexa/core` and `ask-sdk-*`.
   - `@any-agent-alexa/bridge-server` wires `core`, `drivers`, and `alexa-skill` on Fastify 5.
   - `@any-agent-alexa/cli` exposes `init`, `start`, `doctor`, and `set-pin`.
2. **Dual Verbal PIN & Approval Gate (`confirm-write`):**
   - `confirm-write` is now a first-class executable security mode (no longer rejected with `POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1`).
   - **Pre-Flight Approval Gate:** When an `(agentId, workspaceId)` pair resolves to `securityMode === "confirm-write"`, `JobManager.ask()` creates the job with `status: "needs_approval"` and a `pending_approvals` row (`kind: "preflight"`), returning a spoken PIN challenge immediately without spawning the subprocess yet. Once approved via `ConfirmPinIntent` (or loopback `POST /api/approvals/:id/resolve`), the driver starts with write permissions enabled and races against `syncBudgetMs`.
   - **Mid-Run Approval Gate:** When a driver with `capabilities.approvalGate === true` (`acp`, `opencode`, `hermes`) emits `{ type: "needs_approval", approvalId, summary }` during an active run, the driver holds its pending permission promise open and exposes `RunHandle.respondApproval(approvalId, approved)`. `JobManager` transitions the job to `status: "needs_approval"`, records a `pending_approvals` row (`kind: "midrun"`), and returns the localized PIN challenge if still inside the `syncBudgetMs` window (or reports the pending approval on the next `StatusIntent` / `ResultIntent`). When approved, `JobManager` calls `handle.respondApproval(driverApprovalId, true)`, restores `status: "running"`, and races completion against `syncBudgetMs`.
   - **PIN Hashing & Lockout:** PINs are 4–8 ASCII digits, stored in `config.json` only as a salted `node:crypto` `scryptSync` hash (`security.pinHash` + `security.pinSalt`). After `security.maxPinAttempts` (default `3`) consecutive wrong PIN attempts for a user, any active `pending_approvals` for that user are rejected/cancelled and the user is locked out of PIN confirmation for `security.lockoutDurationMs` (default `300000` ms = 5 minutes).
3. **New Native Drivers (`codex`, `hermes`, `http-agent`):**
   - **`codex`:** Spawns `codex exec --json` (or `codex exec resume <sessionId> <prompt> --json`) with `shell: false`. Maps `read-only` to `--sandbox read-only` and `confirm-write` (once approved) / `auto` to `--sandbox workspace-write` (configurable). Parses JSONL events (`thread.started`, `item.started`, `item.completed`, `turn.completed`, `turn.failed`, `error`).
   - **`hermes`:** Follows `stablyai/orca`'s `HERMES_LAUNCH_SPEC` and `HERMES_ACP_DIALECT`. Runs `hermes acp` (checking `<binary> acp --version` with floor `>= 0.23.0` and searching `~/.local/bin/hermes` / `$HERMES_HOME/bin/hermes` in addition to `PATH`). Normalizes `<tool>: <preview>` tool titles and detects `"Hermes is not connected to any AI provider yet."` (`HERMES_NO_PROVIDER`). Also supports `transport: "http"` by delegating to `HttpAgentDriver` for remote Hermes HTTP gateways.
   - **`http-agent`:** Universal remote HTTP driver (`fetchImpl` injectable) supporting three request modes for remote VPS / Tailscale / **OpenClaw** / custom agents:
     1. `"webhook"` (synchronous JSON request/response),
     2. `"runs"` (asynchronous `POST /v1/runs` → polling `GET /v1/runs/:id` → `POST /v1/runs/:id/cancel`),
     3. `"openai-chat"` (OpenAI-compatible `POST /v1/chat/completions`).
4. **Live Tool-Progress Narration (Both Mechanisms):**
   - **Mechanism 1 (Localized Tool & Step Narration in `StatusIntent` / `ResultIntent`):** `JobManager` tracks `toolCallCount` and `lastToolName` on every `progress` event and formats localized, natural-speech progress descriptions in Spanish and English (e.g., classifying tools into terminal/command, file read, file edit, search, web/HTTP, or generic tool) instead of speaking raw English driver strings.
   - **Mechanism 2 (Alexa Progressive Response API — `VoicePlayer.Speak`):** When `alexa.progressiveResponse.enabled` is `true` (default `true`) and the incoming Alexa `RequestEnvelope` includes `context.System.apiEndpoint`, `context.System.apiAccessToken`, and `request.requestId`, `alexa-skill` schedules a best-effort `POST {apiEndpoint}/v1/directives` (`VoicePlayer.Speak`) after `delayMs` (default `1200` ms) if `gateway.ask()` has not settled yet. Errors or timeouts in Progressive Response NEVER fail the turn.
5. **Optional Level-1 LLM `VoiceFormatter`:**
   - Implemented in `core` using native `fetch` (zero external SDK dependencies).
   - Configured under `voice.llmSummarizer` (`enabled`, `baseUrl`, `apiKey` / `apiKeyEnv`, `model`, `timeoutMs`).
   - Only invoked when `enabled === true` and the raw text exceeds a concise threshold or contains technical blocks. Enforces a strict `AbortSignal.timeout(timeoutMs)` (default `1500` ms). Any timeout, HTTP error, or empty completion falls back **immediately and deterministically** to Level-0 `VoiceFormatter.formatForSpeech()`.
6. **Admin API & CLI Additions:**
   - Loopback Admin API (`127.0.0.1:3457`) adds `GET /api/approvals` and `POST /api/approvals/:id/resolve` (`{ approved: boolean }`).
   - CLI adds `any-agent-alexa set-pin` (interactive masked/hidden prompt or `--pin <digits> --config <path>`) and updates `init` and `doctor` for Phase 2 drivers and `confirm-write` PIN validation.

---

## 2. Monorepo Layout Additions

```text
packages/
├── core/
│   └── src/
│       ├── config/           # Updated BridgeConfigSchema (security, voice.llmSummarizer, alexa.progressiveResponse, new driver kinds)
│       ├── contracts/        # Updated BridgeGateway (confirmPin, resolveApproval, listApprovals, onProgress hook), JobRecord, PendingApprovalRecord
│       ├── storage/          # SCHEMA_V2 migration (jobs.tool_call_count, pending_approvals columns, pin_lockouts table)
│       ├── policy/           # PIN hashing/verification (scryptSync), lockout tracking, confirm-write support
│       ├── jobs/             # Pre-flight + mid-run approval orchestration, ConfirmPin flow, localized tool progress
│       └── voice/            # Level-0 + Level-1 LLM VoiceFormatter, tool-category speech helpers, new EN/ES catalog keys
├── drivers/
│   └── src/
│       ├── acp/              # Updated with mid-run respondApproval + Hermes ACP dialect support
│       ├── opencode/         # Updated with mid-run respondApproval for 1.x HTTP and 2.x ACP
│       ├── codex/            # NEW: Codex CLI JSONL driver (codex exec --json / resume)
│       ├── hermes/           # NEW: Hermes driver (hermes acp >= 0.23.0 + optional HTTP delegation)
│       ├── http-agent/       # NEW: Universal HTTP/OpenClaw driver (webhook, /v1/runs, openai-chat)
│       └── registry.ts       # Registers all 7 drivers: claude-code, acp, opencode, generic-cli, codex, hermes, http-agent
├── alexa-skill/
│   ├── skill-package/        # Updated AGENT_NAME slot values (codex, openclaw, http)
│   └── src/
│       ├── progressive.ts    # NEW: Alexa Progressive Response (/v1/directives) client
│       └── handlers/         # Real ConfirmPinIntent handler + Progressive Response wiring on AskAgentIntent
├── bridge-server/
│   └── src/
│       └── app.ts            # Adds GET /api/approvals and POST /api/approvals/:id/resolve
└── cli/
    └── src/
        └── commands/
            ├── set-pin.ts    # NEW: any-agent-alexa set-pin
            ├── init.ts       # Supports codex, hermes, http-agent + optional --pin
            └── doctor.ts     # Validates confirm-write has configured PIN hash + checks new drivers
```

---

## 3. `@any-agent-alexa/core` Specification

### 3.1 Updated Domain & Gateway Contracts (`packages/core/src/contracts/index.ts`)

Extend the existing contracts as follows (keeping all Phase 1 fields backward-compatible):

```ts
export type ApprovalKind = "preflight" | "midrun";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";

export interface PendingApprovalRecord {
  id: string;
  jobId: string;
  userId: string;
  agentId: string;
  workspaceId: string | null;
  kind: ApprovalKind;
  /** Driver-emitted approvalId for mid-run approvals; null for pre-flight. */
  driverApprovalId: string | null;
  summary: string;
  status: ApprovalStatus;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface JobRecord {
  id: string;
  userId: string;
  agentId: string;
  workspaceId: string | null;
  externalSessionId: string | null;
  prompt: string;
  securityMode: SecurityMode;
  status: JobStatus;
  progressSummary: string | null;
  lastToolName: string | null;
  /** Number of tool progress events observed for this job (default 0). */
  toolCallCount: number;
  rawResult: string | null;
  spokenResult: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AskBridgeInput {
  userId: string;
  locale: string;
  query: string;
  agentHint?: string;
  workspaceHint?: string;
  /**
   * Optional callback invoked by JobManager when the job enters "running" or
   * emits its first progress event during the synchronous wait window. Used by
   * alexa-skill to trigger an optional Alexa Progressive Response directive.
   */
  onProgress?: (info: {
    jobId: string;
    agentDisplayName: string;
    speechText: string;
  }) => void;
}

export interface AskBridgeResult {
  outcome:
    | "completed"
    | "pending"
    | "needs_approval"
    | "already_running"
    | "rejected"
    | "error";
  jobId?: string;
  approvalId?: string;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface ConfirmPinInput {
  userId: string;
  locale: string;
  pin: string;
}

export interface ConfirmPinResult {
  outcome:
    | "completed"
    | "pending"
    | "needs_approval"
    | "invalid_pin"
    | "locked_out"
    | "no_pending_approval"
    | "expired"
    | "error";
  jobId?: string;
  approvalId?: string;
  remainingAttempts?: number;
  speechText: string;
  errorCode?: string;
}

export interface ResolveApprovalResult {
  found: boolean;
  resolved: boolean;
  approval?: PendingApprovalRecord;
  job?: JobRecord | null;
}

export interface BridgeGateway {
  ask(input: AskBridgeInput): Promise<AskBridgeResult>;
  confirmPin(input: ConfirmPinInput): Promise<ConfirmPinResult>;
  switchContext(input: SwitchContextInput): Promise<SwitchContextResult>;
  getStatus(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  getResult(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  cancel(userId: string, locale: string, jobId?: string): Promise<JobCancelResult>;
  parseAgentPrompt(transcript: string): AgentHintParseResult;
  startConversation(userId: string): Promise<ConversationResetResult>;
  newConversation(userId: string): Promise<ConversationResetResult>;
}
```

### 3.2 Configuration Schema Extensions (`packages/core/src/config/index.ts`)

1. **`DriverKindSchema`:**
   ```ts
   export const DriverKindSchema = z.enum([
     "acp",
     "claude-code",
     "opencode",
     "generic-cli",
     "codex",
     "hermes",
     "http-agent",
   ]);
   ```
2. **`SecurityConfigSchema` (`config.security`):**
   ```ts
   export const SecurityConfigSchema = z.object({
     /** Hex-encoded scrypt hash of the verbal PIN. */
     pinHash: z.string().regex(/^[0-9a-f]{64,128}$/i).optional(),
     /** Hex-encoded 16-byte random salt used with scryptSync. */
     pinSalt: z.string().regex(/^[0-9a-f]{32,64}$/i).optional(),
     /** Time window (ms) before a pending approval expires. Default 180000 (3 min). */
     approvalTtlMs: z.number().int().min(30000).max(900000).default(180000),
     /** Maximum consecutive wrong PIN attempts before lockout. Default 3. */
     maxPinAttempts: z.number().int().min(1).max(10).default(3),
     /** Lockout duration (ms) after reaching maxPinAttempts. Default 300000 (5 min). */
     lockoutDurationMs: z.number().int().min(30000).max(3600000).default(300000),
   });
   ```
   - Refinement in `SecurityConfigSchema`: if either `pinHash` or `pinSalt` is provided, BOTH must be present.
3. **`ProgressiveResponseConfigSchema` (under `config.alexa.progressiveResponse`):**
   ```ts
   export const ProgressiveResponseConfigSchema = z.object({
     enabled: z.boolean().default(true),
     /** Delay (ms) before sending VoicePlayer.Speak if the run is still in flight. */
     delayMs: z.number().int().min(300).max(4000).default(1200),
     /** Timeout (ms) for the outbound HTTPS call to Alexa /v1/directives. */
     timeoutMs: z.number().int().min(300).max(3000).default(1500),
   });
   ```
   Add `progressiveResponse: ProgressiveResponseConfigSchema.default({})` to `AlexaConfigSchema`.
4. **`LlmSummarizerConfigSchema` (under `config.voice.llmSummarizer`):**
   ```ts
   export const LlmSummarizerConfigSchema = z.object({
     enabled: z.boolean().default(false),
     /** OpenAI-compatible base URL (e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1). */
     baseUrl: z.string().url().default("https://api.openai.com/v1"),
     /** Direct API key (optional if apiKeyEnv is used or local Ollama requires none). */
     apiKey: z.string().min(1).optional(),
     /** Environment variable holding the API key. Default "OPENAI_API_KEY". */
     apiKeyEnv: z.string().min(1).default("OPENAI_API_KEY"),
     /** Model ID for fast voice summarization. */
     model: z.string().min(1).default("gpt-4o-mini"),
     /** Strict timeout (ms) before falling back to Level-0 formatter. */
     timeoutMs: z.number().int().min(300).max(4000).default(1500),
     /** Minimum character length before invoking the LLM summarizer. Default 240. */
     minCharsForLlm: z.number().int().min(50).max(2000).default(240),
   });
   ```
   Add `llmSummarizer: LlmSummarizerConfigSchema.default({})` to `VoiceConfigSchema`.
5.Add `security: SecurityConfigSchema.default({})` to `BridgeConfigSchema`.

### 3.3 SQLite Schema Migration v2 (`packages/core/src/storage/sqlite-store.ts`)

Keep `SCHEMA_V1` intact and apply `SCHEMA_V2` inside `migrate()` when version `2` is not yet in `schema_migrations`:

```sql
ALTER TABLE jobs ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE pending_approvals ADD COLUMN agent_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pending_approvals ADD COLUMN workspace_id TEXT;
ALTER TABLE pending_approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'preflight';
ALTER TABLE pending_approvals ADD COLUMN driver_approval_id TEXT;

CREATE INDEX IF NOT EXISTS idx_pending_approvals_user_status
  ON pending_approvals(user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS pin_attempts (
  user_id TEXT PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
```

- **Crash recovery update (`recoverInterruptedJobs()`):**
  - In addition to marking interrupted `jobs` (`status IN ('queued', 'running', 'needs_approval')`) as `failed` (`DAEMON_RESTARTED`), also update any `pending_approvals` with `status = 'pending'` to `status = 'cancelled'`, `resolved_at = now`.
- **New `SqliteStore` methods:**
  - `incrementJobToolProgress(jobId: string, summary: string, toolName?: string): number` — increments `tool_call_count = tool_call_count + 1`, updates `progress_summary`, `last_tool_name`, `updated_at`, and returns the new `tool_call_count`.
  - `findLatestPendingApprovalForUser(userId: string): PendingApprovalRecord | null` — selects the newest `pending_approvals` row for `userId` with `status = 'pending'`.
  - `listPendingApprovals(options?: { status?: ApprovalStatus; limit?: number }): PendingApprovalRecord[]`.
  - `updatePendingApprovalStatus(id: string, status: ApprovalStatus, resolvedAt?: string): void`.
  - `cancelPendingApprovalsForJob(jobId: string): number` — marks any `pending` approvals for `jobId` as `'cancelled'`.
  - `getPinAttemptState(userId: string): { failedAttempts: number; lockedUntil: string | null }`.
  - `recordPinFailure(userId: string, maxAttempts: number, lockoutDurationMs: number): { failedAttempts: number; lockedOut: boolean; lockedUntil: string | null; remainingAttempts: number }`.
  - `resetPinAttempts(userId: string): void`.

### 3.4 Policy Engine & PIN Cryptography (`packages/core/src/policy/index.ts`)

1. **PIN Hashing & Verification (using `node:crypto` `scryptSync`, `randomBytes`, `timingSafeEqual`):**
   - `export const PIN_FORMAT_REGEX = /^\d{4,8}$/;`
   - `hashPin(pin: string, saltHex?: string): { pinHash: string; pinSalt: string }`:
     - Validates `PIN_FORMAT_REGEX.test(pin.trim())`; throws `PolicyError("PIN_INVALID_FORMAT", "PIN must be 4 to 8 digits")` if invalid.
     - Uses 16-byte salt (`saltHex ?? randomBytes(16).toString("hex")`) and `scryptSync(pin.trim(), Buffer.from(pinSalt, "hex"), 32).toString("hex")`.
   - `verifyPin(pin: string, pinHash: string, pinSalt: string): boolean`:
     - Returns `false` if `!PIN_FORMAT_REGEX.test(pin.trim())`.
     - Computes `scryptSync` and compares with `Buffer.from(pinHash, "hex")` using `timingSafeEqual`.
2. **`PolicyEngine` methods:**
   - `resolve(agentId: string, workspaceId: string | null): SecurityMode` (same precedence as Phase 1).
   - `isAllowed(mode: SecurityMode): boolean` — returns `true` for `"read-only"`, `"confirm-write"`, and `"auto"`.
   - `hasConfiguredPin(): boolean` — returns `Boolean(this.config.security.pinHash && this.config.security.pinSalt)`.
   - `verifyUserPin(pin: string): boolean` — returns `false` if `!this.hasConfiguredPin()`, else calls `verifyPin`.

### 3.5 `JobManager` Approval & Confirmation Flow (`packages/core/src/jobs/index.ts`)

#### A. Pre-Flight `confirm-write` in `JobManager.ask()`
When `securityMode === "confirm-write"`:
1. Check `this.policy.hasConfiguredPin()`. If `false`:
   - Write audit log (`outcome: "denied"`, `detail: "PIN_NOT_CONFIGURED"`).
   - Return `{ outcome: "rejected", errorCode: "PIN_NOT_CONFIGURED", agentId, agentDisplayName, speechText: message(locale, "pinNotConfigured") }`.
2. Create the `JobRecord` with `status: "needs_approval"` and insert into `jobs`.
3. Create a `PendingApprovalRecord`:
   - `id: randomUUID()`, `jobId`, `userId`, `agentId`, `workspaceId`, `kind: "preflight"`, `driverApprovalId: null`, `summary: query.slice(0, 200)`, `status: "pending"`, `expiresAt: new Date(Date.now() + this.config.security.approvalTtlMs).toISOString()`.
4. Update `user_context.last_job_id = jobId` and insert audit log (`action: "approval_requested"`, `outcome: "needs_approval"`).
5. Return:
   ```ts
   {
     outcome: "needs_approval",
     jobId,
     approvalId: approval.id,
     agentId,
     agentDisplayName,
     ...(workspaceId !== null ? { workspaceId } : {}),
     ...(workspaceDisplayName !== undefined ? { workspaceDisplayName } : {}),
     speechText: message(locale, "pinRequiredPreflight", { agent: agentDisplayName }),
   }
   ```

#### B. Mid-Run `needs_approval` Event from a Driver
When a running driver emits `{ type: "needs_approval", approvalId: driverApprovalId, summary }`:
1. If `securityMode === "read-only"` or `!driver.capabilities.approvalGate` or `entry.handle?.respondApproval === undefined`:
   - Fail closed immediately: reject approval if possible (`entry.handle?.respondApproval?.(driverApprovalId, false)`), cancel the job, and fail with `READ_ONLY_WRITE_DENIED` (`message(locale, "readOnlyWriteDenied")`).
2. If `securityMode === "confirm-write"` (which occurs when a driver starts in `read-only` or `confirm-write` and asks for permission mid-run):
   - If `!this.policy.hasConfiguredPin()`: reject permission and fail job with `PIN_NOT_CONFIGURED`.
   - Transition job in SQLite: `this.store.updateJob(jobId, { status: "needs_approval", progressSummary: summary })`.
   - Insert `PendingApprovalRecord` (`kind: "midrun"`, `driverApprovalId`, `summary`, `status: "pending"`, `expiresAt`).
   - Insert audit log (`action: "midrun_approval_requested"`).
   - Notify any active synchronous budget waiter (`notifyWaitWindow()`) so `ask()` or `confirmPin()` can return immediately with `outcome: "needs_approval"` and `speechText: message(locale, "pinRequiredMidrun", { agent: agentDisplayName, summary })` instead of waiting for the full 5s timer to expire!

#### C. `JobManager.confirmPin(input: ConfirmPinInput)`
1. Look up the user's lockout state via `this.store.getPinAttemptState(input.userId)`.
   - If `lockedUntil !== null && Date.parse(lockedUntil) > Date.now()`:
     - Audit log (`intentName: "ConfirmPinIntent"`, `action: "pin_verify"`, `outcome: "locked_out"`).
     - Return `{ outcome: "locked_out", errorCode: "PIN_LOCKED_OUT", speechText: message(locale, "pinLockedOut") }`.
2. Find the latest pending approval for `input.userId` (`this.store.findLatestPendingApprovalForUser(input.userId)`).
   - If `null`: return `{ outcome: "no_pending_approval", speechText: message(locale, "noPendingApproval") }`.
3. Check expiry (`Date.parse(approval.expiresAt) <= Date.now()`):
   - If expired: mark approval `status = "expired"`, cancel/fail the associated job (`APPROVAL_EXPIRED`), and return `{ outcome: "expired", jobId: approval.jobId, approvalId: approval.id, errorCode: "APPROVAL_EXPIRED", speechText: message(locale, "approvalExpired") }`.
4. Check `this.policy.hasConfiguredPin()`:
   - If `false`: return `{ outcome: "error", errorCode: "PIN_NOT_CONFIGURED", speechText: message(locale, "pinNotConfigured") }`.
5. Verify PIN via `this.policy.verifyUserPin(input.pin)`:
   - If `false`:
     - Call `const attempt = this.store.recordPinFailure(input.userId, this.config.security.maxPinAttempts, this.config.security.lockoutDurationMs)`.
     - If `attempt.lockedOut`:
       - Mark approval `status = "rejected"`.
       - Cancel the job (`PIN_LOCKED_OUT`) and call `entry.handle?.respondApproval?.(approval.driverApprovalId, false)` / `cancel()`.
       - Audit log (`outcome: "locked_out"`).
       - Return `{ outcome: "locked_out", jobId: approval.jobId, approvalId: approval.id, remainingAttempts: 0, errorCode: "PIN_LOCKED_OUT", speechText: message(locale, "pinLockedOut") }`.
     - Else:
       - Audit log (`outcome: "invalid_pin"`).
       - Return `{ outcome: "invalid_pin", jobId: approval.jobId, approvalId: approval.id, remainingAttempts: attempt.remainingAttempts, errorCode: "PIN_INVALID", speechText: message(locale, "pinInvalid", { remaining: String(attempt.remainingAttempts) }) }`.
6. **PIN is valid:**
   - Call `this.store.resetPinAttempts(input.userId)`.
   - Delegate to `this.approveAndWait(approval, locale, "ConfirmPinIntent")` (shared with Admin API approval resolution).

#### D. Shared Approval Execution (`approveAndWait` & `resolveApprovalById`)
- Mark `approval` as `status = "approved"`, `resolvedAt = nowIso()`.
- Record audit log (`action: "approval_granted"`, `outcome: "approved"`).
- **Case 1 (`approval.kind === "preflight"`):**
  - Load `job = this.store.getJob(approval.jobId)`.
  - Start the driver via `startAndWait(...)` passing `securityMode: "confirm-write"` (which drivers treat as write-approved for pre-flight CLI flags, while mid-run ACP/OpenCode permission requests during a `confirm-write` job can either be auto-approved if already pre-flight approved or gated per driver capability: **Decision:** once a `confirm-write` job has been pre-flight approved by PIN, the driver run executes with write permissions enabled for that job turn).
- **Case 2 (`approval.kind === "midrun"`):**
  - Look up `active = this.activeRuns.get(approval.jobId)`.
  - Update job `status = "running"`.
  - Invoke `await active.handle.respondApproval(approval.driverApprovalId!, true)`.
  - Race the active run's completion/next-approval promise against `this.config.alexa.syncBudgetMs` and return `completed`, `needs_approval`, `pending`, or `error`.
- **Admin API Out-of-Band Resolution (`resolveApprovalById(approvalId: string, approved: boolean)`):**
  - If `approved === false`: mark approval `rejected`, cancel the job (`APPROVAL_REJECTED`), call `handle.respondApproval(driverApprovalId, false)` if mid-run, and return `{ found: true, resolved: true, approval, job }`.
  - If `approved === true`: mark approval `approved` and start/resume the run (without needing to block on the Alexa 5s budget if triggered from Admin API, or awaiting a short settle).

#### E. Cancellation Cleanup
Whenever `cancelJobRecord` or `shutdown` cancels a job, also call `this.store.cancelPendingApprovalsForJob(job.id)` so no orphaned pending approvals remain.

### 3.6 Live Tool-Progress Narration (`packages/core/src/voice/`)

#### Mechanism 1: Localized Tool & Step Narration
Add a deterministic tool-narration helper `formatToolProgressSpeech(options: { locale: string; agentDisplayName: string; toolName?: string | null; progressSummary?: string | null; toolCallCount: number }): string` in `packages/core/src/voice/`:

1. Classify `toolName` / `progressSummary` (case-insensitive) into a normalized tool category:
   - **`terminal`**: matches `bash`, `sh`, `zsh`, `cmd`, `exec`, `terminal`, `command`, `shell`, `run`
   - **`read`**: matches `read`, `cat`, `view`, `open`, `file_read`
   - **`edit`**: matches `write`, `edit`, `patch`, `replace`, `create`, `delete`, `apply_diff`
   - **`search`**: matches `grep`, `glob`, `search`, `find`, `ls`, `list`, `ripgrep`
   - **`web`**: matches `fetch`, `webfetch`, `websearch`, `http`, `curl`, `browser`
   - **`think`**: matches `think`, `plan`, `reason`, `todo`
   - **`other`**: anything else (clean alphanumeric tool name, or generic step)
2. Use localized message templates in `en.json` and `es.json`:
   - `progressTerminal`: EN `"{agent} is running a terminal command"` / ES `"{agent} está ejecutando un comando en la terminal"`
   - `progressRead`: EN `"{agent} is reading project files"` / ES `"{agent} está leyendo archivos del proyecto"`
   - `progressEdit`: EN `"{agent} is editing code"` / ES `"{agent} está editando código"`
   - `progressSearch`: EN `"{agent} is searching the project"` / ES `"{agent} está buscando en el proyecto"`
   - `progressWeb`: EN `"{agent} is checking the web"` / ES `"{agent} está consultando la red"`
   - `progressThink`: EN `"{agent} is analyzing the plan"` / ES `"{agent} está analizando el plan"`
   - `progressGeneric`: EN `"{agent} is using {tool}"` / ES `"{agent} está usando {tool}"`
   - Step count suffix (when `toolCallCount > 1`):
     - `progressStepsSuffix`: EN `" ({count} steps so far)."` / ES `" (lleva {count} pasos)."`
3. When `getStatus()` or `getResult()` is called for a job:
   - If `job.status === "needs_approval"`: speak `message(locale, "statusNeedsApproval", { agent: agentDisplayName })`.
   - If `job.status === "running"` or `"queued"`:
     - If `job.toolCallCount > 0` or `job.lastToolName !== null`: build the localized narration via `formatToolProgressSpeech(...)` instead of reading the raw English `job.progressSummary`.
     - Else if `job.progressSummary` is non-empty: speak `job.progressSummary`.
     - Else: speak `message(locale, "working")`.

#### First-Progress Callback for Mechanism 2 (Progressive Response)
In `JobManager.startAndWait()`:
- Trigger `input.onProgress?.({ jobId, agentDisplayName, speechText })` when the job enters `"running"` (with `message(locale, "progressiveWorking", { agent: agentDisplayName })`) and on the first `progress` event (with `formatToolProgressSpeech(...)`).

### 3.7 `VoiceFormatter` Level 1 (Optional LLM Summarizer, `packages/core/src/voice/voice-formatter.ts`)

1. Preserve synchronous `formatForSpeech(rawText, preFormattedSummary?, locale?)` for Level-0 formatting so all existing synchronous callers and tests continue working untouched.
2. Add `async formatForSpeechAsync(rawText: string, preFormattedSummary?: string, locale = "es-ES"): Promise<string>`:
   - First compute `const level0 = this.formatForSpeech(rawText, preFormattedSummary, locale)`.
   - If `!this.llmConfig?.enabled`: return `level0`.
   - If `preFormattedSummary?.trim()` is already provided: return `level0`.
   - If `rawText.trim().length < (this.llmConfig.minCharsForLlm ?? 240)` and `!/```/.test(rawText)`: return `level0` (fast path: short prose needs no LLM call).
   - Resolve API key: `const apiKey = this.llmConfig.apiKey ?? this.env[this.llmConfig.apiKeyEnv ?? "OPENAI_API_KEY"]`.
   - Call `POST ${baseUrl.replace(/\/+$/, "")}/chat/completions` using injectable `this.fetchImpl` with `AbortSignal.timeout(this.llmConfig.timeoutMs ?? 1500)`:
     - Headers: `Content-Type: application/json`, plus `Authorization: Bearer ${apiKey}` when `apiKey` is non-empty.
     - Body:
       ```json
       {
         "model": "<config.model>",
         "temperature": 0.2,
         "max_tokens": 180,
         "messages": [
           { "role": "system", "content": "<formatterText(locale, 'promptInstruction')>" },
           { "role": "user", "content": "<rawText.slice(0, 8000)>" }
         ]
       }
       ```
   - Extract `choices?.[0]?.message?.content`. If non-empty string, pass it through `this.formatForSpeech(llmText, undefined, locale)` to guarantee length/markdown invariants and return it.
   - On **any** error, timeout, non-2xx status, or empty content: silently return `level0`.
3. Update `JobManager` (`completeJob`) to await `this.voice.formatForSpeechAsync(rawText, spokenSummary, locale)` before persisting `spokenResult` and settling the job.

---

## 4. `@any-agent-alexa/drivers` Specification

### 4.1 Mid-Run `respondApproval` Support in `acp` and `opencode`

1. **`AcpDriver` (`packages/drivers/src/acp/index.ts`):**
   - Maintain a map `pendingApprovals = new Map<string, { rpcId: unknown; allowOption?: JsonRpcRecord; rejectOption?: JsonRpcRecord }>()`.
   - In `handlePermissionRequest(id, params)`:
     - `auto` mode: immediately select `allowOption` (unchanged).
     - `read-only` mode with `read` / `search` / `think`: immediately select `allowOption` (unchanged).
     - `confirm-write` mode:
       - If the job was already pre-flight approved (`input.securityMode === "confirm-write"` and `config.pauseOnWriteInConfirmMode !== true`), OR when `input.securityMode === "read-only"` and `config.interactiveApproval === true`:
       - **Exact rule for `AcpDriver` permission requests:**
         - If `input.securityMode === "auto"`: auto-allow immediately.
         - If `input.securityMode === "read-only"`: allow `read`/`search`/`think`; for write/execute tools, reject immediately and emit `needs_approval` (which `JobManager` fails closed with `READ_ONLY_WRITE_DENIED`).
         - If `input.securityMode === "confirm-write"`:
           - Store `{ rpcId: id, allowOption, rejectOption }` in `pendingApprovals` keyed by `String(id)` and emit `{ type: "needs_approval", approvalId: String(id), summary: title }` **without** replying to the JSON-RPC request yet (unless pre-flight approval already covered the turn; to support both pre-flight and mid-run cleanly: when `AcpDriver` runs in `confirm-write`, if `config.midRunApproval === true` it pauses on `session/request_permission` and waits for `handle.respondApproval(approvalId, approved)`; by default after pre-flight PIN approval it selects `allowOption`, and whenever `pendingApprovals` has an entry, `handle.respondApproval(approvalId, approved)` sends `selectOption(approved ? allowOption : rejectOption)`!).
   - Even simpler and more universal rule for `AcpDriver` & `OpenCodeDriver`:
     - Whenever `handlePermissionRequest` is about to emit `needs_approval`, instead of rejecting before `JobManager` can decide:
       - If `input.securityMode === "read-only"`: select `rejectOption` and emit `needs_approval` (so the subprocess is immediately told no, and `JobManager` fails closed).
       - If `input.securityMode === "confirm-write"`: if `config.requireMidRunPin === true`, hold the permission request in `pendingApprovals` and emit `needs_approval`; otherwise (since pre-flight PIN was already verified before `startRun`), select `allowOption` so the user is not forced to speak their PIN five times in a single turn. And expose `respondApproval(approvalId, approved)` on `RunHandle` so any held request (e.g. when `requireMidRunPin === true` or in drivers that only gate mid-run) is resolved cleanly!
     - On `cancel()` or process exit: resolve any remaining `pendingApprovals` with `selectOption(rejectOption)`.

2. **`OpenCodeDriver` (`packages/drivers/src/opencode/index.ts`):**
   - For 1.x HTTP (`handlePermission`):
     - Store pending permission IDs in `pendingPermissions = new Set<string>()`.
     - Implement `handle.respondApproval(approvalId, approved)` calling `await postPermission(approvalId, approved)`.

### 4.2 Native `codex` Driver (`packages/drivers/src/codex/index.ts`)

Spawns OpenAI's Codex CLI (`codex exec --json`) in headless JSONL mode with `shell: false`.

- **Config Schema (`CodexConfigSchema`):**
  ```ts
  export const CodexConfigSchema = z.object({
    command: z.string().min(1).default("codex"),
    model: z.string().min(1).optional(),
    profile: z.string().min(1).optional(),
    /** Sandbox mode used when securityMode is "auto" or approved "confirm-write". */
    writeSandbox: z
      .enum(["workspace-write", "danger-full-access"])
      .default("workspace-write"),
    /** Pass --skip-git-repo-check so non-git workspaces do not fail. Default true. */
    skipGitRepoCheck: z.boolean().default(true),
    extraArgs: z.array(z.string()).default([]),
    env: z.record(z.string()).optional(),
  });
  ```
- **Capabilities:**
  ```ts
  {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: true,
    approvalGate: false,
  }
  ```
- **Argument Construction (`shell: false`):**
  - Sandbox flag:
    - `input.securityMode === "read-only"` -> `["--sandbox", "read-only"]`
    - `input.securityMode === "confirm-write"` or `"auto"` -> `["--sandbox", config.writeSandbox]`
  - Optional global/exec flags:
    - If `config.model`: `["--model", config.model]`
    - If `config.profile`: `["--profile", config.profile]`
    - If `config.skipGitRepoCheck`: `["--skip-git-repo-check"]`
    - `...config.extraArgs`
  - Subcommand:
    - **New session (`input.externalSessionId === undefined`):**
      `["exec", "--json", ...flags, input.prompt]`
    - **Resume session (`input.externalSessionId !== undefined`):**
      `["exec", "resume", "--json", ...flags, input.externalSessionId, input.prompt]`
- **JSONL Event Parsing (line-buffered `stdout`):**
  - Ignore non-JSON lines safely.
  - `event.type === "thread.started"`:
    - Extract `threadId = event.thread_id ?? event.threadId`. If non-empty string, emit `{ type: "session_bound", externalSessionId: threadId }`.
  - `event.type === "item.started"` or `"item.updated"` or `"item.completed"`:
    - Inspect `item = event.item`:
      - `item?.type === "command_execution"`:
        - On `item.started`: emit `{ type: "progress", toolName: "bash", summary: typeof item.command === "string" ? `Running ${item.command}` : "Running command" }`.
      - `item?.type === "mcp_tool_call"` or `"tool_call"`:
        - Emit `{ type: "progress", toolName: item.tool ?? item.name ?? "tool", summary: `Using ${item.tool ?? item.name ?? "tool"}` }`.
      - `item?.type === "file_change"` or `"patch"`:
        - Emit `{ type: "progress", toolName: "edit", summary: "Editing files" }`.
      - `item?.type === "agent_message"` or `"message"`:
        - If `typeof item.text === "string"` and `item.text.trim() !== ""`: update `lastAgentMessage = item.text`.
        - Else if `Array.isArray(item.content)`: concatenate text blocks `{ type: "text" | "output_text", text }` into `lastAgentMessage`.
  - `event.type === "turn.completed"` or `"thread.completed"`:
    - Emit `{ type: "completed", rawText: lastAgentMessage }` and mark settled.
  - `event.type === "turn.failed"` or `"error"`:
    - Extract `msg = event.error?.message ?? event.message ?? "Codex execution failed"`.
    - Emit `{ type: "error", code: "CODEX_RUN_ERROR", message: msg, recoverable: false }` and mark settled.
  - On process `close(code)`:
    - If not settled and not cancelled:
      - If `code === 0` and `lastAgentMessage !== ""`: emit `{ type: "completed", rawText: lastAgentMessage }`.
      - Else: emit `{ type: "error", code: `CODEX_EXIT_${String(code)}`, message: tail(stderr, 500) || `Codex exited with code ${String(code)}`, recoverable: false }`.
- **`healthcheck`:**
  - Runs `spawn(config.command, ["--version"], { shell: false })` with `3000 ms` timeout; returns `{ ok: true, detail: stdout.trim() || "codex --version exited 0" }` on exit `0`.

### 4.3 `hermes` Driver (`packages/drivers/src/hermes/index.ts`)

Follows `stablyai/orca`'s `HERMES_LAUNCH_SPEC` (`hermes acp`, minimum version `0.23.0`) and `HERMES_ACP_DIALECT`, with optional HTTP delegation for remote Hermes servers.

- **Config Schema (`HermesConfigSchema`):**
  ```ts
  export const HermesConfigSchema = z.object({
    /** Hermes executable name or path. Searched in PATH, ~/.local/bin, and $HERMES_HOME/bin. */
    hermesBinary: z.string().min(1).default("hermes"),
    transport: z.enum(["acp", "http"]).default("acp"),
    profile: z.string().min(1).optional(),
    env: z.record(z.string()).optional(),
    acpInitTimeoutMs: z.number().int().positive().default(15000),
    requireMidRunPin: z.boolean().default(false),
    /** Optional HTTP configuration when transport === "http". */
    http: z.record(z.unknown()).optional(),
  });
  ```
- **Binary Resolution & Version Detection (`packages/drivers/src/hermes/version.ts`):**
  - `resolveHermesBinary(configuredBinary: string, env?: NodeJS.ProcessEnv, homeDir?: string): string`:
    - If `configuredBinary` is executable via `isExecutableAvailable(configuredBinary)`, return it.
    - Otherwise check candidate install directories (matching Orca):
      1. `join(homeDir, ".local", "bin", "hermes")`
      2. `join(env.HERMES_HOME ?? join(homeDir, ".hermes"), "bin", "hermes")`
    - Return the first executable match, or `configuredBinary` if none found.
  - **CRITICAL (from Orca):** Never run bare `hermes --version` because Hermes checks for updates over the network first. Always run `<resolvedBinary> acp --version` (`shell: false`, `3000 ms` timeout).
  - Floor: **`0.23.0`** (`HERMES_MINIMUM_VERSION = { major: 0, minor: 23, patch: 0 }`).
  - If binary is missing -> `HERMES_BINARY_NOT_FOUND`.
  - If version is below `0.23.0` -> `HERMES_VERSION_UNSUPPORTED`.
- **Hermes ACP Dialect in `AcpDriver` (`packages/drivers/src/acp/index.ts`):**
  - When `AcpDriver` runs Hermes (or for all ACP runs, as these normalizations are safe and beneficial):
    1. **Tool Title Normalization (`^([a-z][a-z0-9_]*)(?::\s+([\s\S]+)|$)`):** If a `tool_call` / `tool_call_update` has `title` like `"terminal: pytest -q"` or `"read_file: src/index.ts"`, extract the prefix before `:` (`"terminal"`, `"read_file"`) as `toolName` and keep the full `title` as `summary`.
    2. **Unconfigured Provider Detection (`^(?:\u26A0\uFE0F )?Hermes is not connected to any AI provider yet\.`):** If the accumulated assistant reply or RPC error matches this notice, emit `{ type: "error", code: "HERMES_NO_PROVIDER", message: "Hermes is not connected to any AI provider yet. Run 'hermes model' to configure a provider.", recoverable: true }`.
- **Execution (`startRun`):**
  - If `config.transport === "http"`: delegate to `HttpAgentDriver` using `config.http ?? {}`.
  - If `config.transport === "acp"`:
    - Detect & validate version via `detectHermesVersion(resolvedBinary)`. Throw `DriverError(code, message)` on failure.
    - Delegate to `AcpDriver` with `command: resolvedBinary`, `args: config.profile ? ["--profile", config.profile, "acp"] : ["acp"]`, `env: config.env`, `initTimeoutMs: config.acpInitTimeoutMs`.
- **`healthcheck`:**
  - If `transport === "http"`: delegate to `HttpAgentDriver.healthcheck(config.http ?? {})`.
  - If `transport === "acp"`: run version detection (`hermes acp --version >= 0.23.0`), then run bounded `initializeAcp` handshake (`timeoutMs: Math.min(config.acpInitTimeoutMs, 5000)`).

### 4.4 `http-agent` Driver (`packages/drivers/src/http-agent/index.ts`)

Universal HTTP client driver for remote agents (OpenClaw, remote Hermes HTTP gateways, custom webhooks, LangGraph/REST `/v1/runs`, or OpenAI-compatible endpoints). All network calls go through an injectable `fetchImpl` so tests run 100% offline.

- **Config Schema (`HttpAgentConfigSchema`):**
  ```ts
  export const HttpAgentConfigSchema = z.object({
    baseUrl: z.string().url(),
    /**
     * Protocol mode:
     * - "webhook": POST requestPath -> immediate JSON response
     * - "runs": POST runsPath -> poll GET runsPath/:id -> cancel POST runsPath/:id/cancel
     * - "openai-chat": POST /v1/chat/completions (OpenAI-compatible, e.g. OpenClaw / LiteLLM)
     */
    mode: z.enum(["webhook", "runs", "openai-chat"]).default("webhook"),
    requestPath: z.string().min(1).default("/v1/ask"),
    runsPath: z.string().min(1).default("/v1/runs"),
    healthPath: z.string().min(1).default("/health"),
    bearerToken: z.string().min(1).optional(),
    bearerTokenEnv: z.string().min(1).optional(),
    headers: z.record(z.string()).default({}),
    model: z.string().min(1).optional(),
    pollIntervalMs: z.number().int().min(50).max(10000).default(750),
    requestTimeoutMs: z.number().int().min(500).max(600000).default(120000),
    /** Dot-paths for custom JSON responses in webhook/runs modes. */
    resultJsonPath: z.string().min(1).default("result"),
    sessionIdJsonPath: z.string().min(1).default("sessionId"),
  });
  ```
- **Capabilities:**
  ```ts
  {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: true,
    approvalGate: false,
  }
  ```
- **Authentication Headers:**
  - Merge `Content-Type: application/json`, `config.headers`, and `Authorization: Bearer <token>` (from `config.bearerToken ?? process.env[config.bearerTokenEnv]`).
  - If server responds `401` or `403`, emit/throw `HTTP_AGENT_AUTH_FAILED`.
- **Mode 1: `"webhook"`:**
  - `POST {baseUrl}{requestPath}` with `{ runId: input.runId, prompt: input.prompt, sessionId: input.externalSessionId, cwd: input.cwd, securityMode: input.securityMode, model: config.model }`.
  - Extract session ID via `getJsonPath(payload, config.sessionIdJsonPath) ?? payload.session_id`; if found, emit `session_bound`.
  - Extract answer via `getJsonPath(payload, config.resultJsonPath) ?? payload.text ?? payload.output ?? payload.response ?? payload.message`. Emit `completed`.
  - Cancel aborts the in-flight `AbortController`.
- **Mode 2: `"runs"` (Async `/v1/runs` pattern):**
  - `POST {baseUrl}{runsPath}` with `{ prompt: input.prompt, sessionId: input.externalSessionId, cwd: input.cwd, securityMode: input.securityMode, model: config.model }`.
  - Expect `{ runId: string, sessionId?: string, status?: string, result?: string }` (also accepts `id` / `run_id` and `session_id`).
  - If `sessionId` present, emit `session_bound`.
  - If initial response already has `status === "completed"` and a result, emit `completed` immediately.
  - Otherwise poll `GET {baseUrl}{runsPath}/{encodeURIComponent(remoteRunId)}` every `config.pollIntervalMs`:
    - If `payload.progress` or `payload.tool` or `payload.currentTool` is present and changed since last poll: emit `{ type: "progress", toolName: payload.tool ?? payload.currentTool, summary: payload.progress ?? `Using ${payload.tool ?? payload.currentTool}` }`.
    - If `payload.status === "completed"` or `"succeeded"` or `"done"`: extract text via `getJsonPath(payload, config.resultJsonPath) ?? payload.output ?? payload.text` -> emit `completed`.
    - If `payload.status === "failed"` or `"error"`: emit `{ type: "error", code: "HTTP_AGENT_RUN_FAILED", message: payload.error ?? "Remote run failed", recoverable: false }`.
  - On `handle.cancel()`: abort polling and send best-effort `POST {baseUrl}{runsPath}/{encodeURIComponent(remoteRunId)}/cancel`.
- **Mode 3: `"openai-chat"` (OpenClaw / OpenAI-compatible gateways):**
  - `POST {baseUrl}/chat/completions` (or `{baseUrl}{requestPath}` if `requestPath !== "/v1/ask"`) with `{ model: config.model ?? "default", messages: [{ role: "user", content: input.prompt }], user: input.externalSessionId }`.
  - Extract `choices?.[0]?.message?.content` -> emit `completed`.
- **`healthcheck`:**
  - `GET {baseUrl}{config.healthPath}` with `3000 ms` timeout. Returns `{ ok: response.ok, detail: `GET ${config.healthPath} -> ${response.status}` }`.

---

## 5. `@any-agent-alexa/alexa-skill` Specification

### 5.1 Real `ConfirmPinIntent` Handler (`packages/alexa-skill/src/handlers/index.ts`)

Replace the Phase 1 stub with the real gateway call:

1. Extract `pin = slotValue(input, "pin")`.
2. Notice that Alexa STT occasionally transcribes spoken numbers with spaces or words or `?`; trim whitespace. If `pin === undefined` or `pin === ""`:
   - Respond with `strings.confirmPinEmpty` and reprompt `strings.confirmPinReprompt` (`shouldEndSession: false`).
3. Call `const result = await gateway.confirmPin({ userId: userIdOf(input), locale: localeOf(input, defaultLocale), pin })`.
4. Return `respond(input, result.speechText)` (`shouldEndSession: false`).

### 5.2 Alexa Progressive Response Client (`packages/alexa-skill/src/progressive.ts`)

Implement `AlexaProgressiveResponseClient`:

```ts
export interface ProgressiveDirectiveInput {
  apiEndpoint: string;
  apiAccessToken: string;
  requestId: string;
  speechText: string;
}

export interface ProgressiveResponseClient {
  sendSpeakDirective(input: ProgressiveDirectiveInput): Promise<boolean>;
}
```

- Default implementation `HttpProgressiveResponseClient`:
  - Accepts `{ fetchImpl?: typeof fetch; timeoutMs?: number }`.
  - Sends `POST ${apiEndpoint.replace(/\/+$/, "")}/v1/directives` with:
    - Headers: `Authorization: Bearer ${apiAccessToken}`, `Content-Type: application/json`
    - Body:
      ```json
      {
        "header": { "requestId": "<requestId>" },
        "directive": {
          "type": "VoicePlayer.Speak",
          "speech": "<speechText>"
        }
      }
      ```
  - Swallows any network error / non-2xx status and returns `false` (returns `true` on 2xx). Never throws.
- **Wiring in `askAgent` handler (`packages/alexa-skill/src/handlers/index.ts`):**
  - Extract `apiEndpoint = input.requestEnvelope.context?.System?.apiEndpoint`, `apiAccessToken = input.requestEnvelope.context?.System?.apiAccessToken`, `requestId = input.requestEnvelope.request?.requestId`.
  - If progressive responses are enabled and all three fields are non-empty strings:
    - Track `latestProgressSpeech = strings.progressiveWorking` (updated whenever `onProgress` fires from `gateway.ask`).
    - Schedule a timer for `progressiveConfig.delayMs` (default `1200 ms`).
    - If `gateway.ask()` has not resolved when the timer fires, call `void progressiveClient.sendSpeakDirective({ apiEndpoint, apiAccessToken, requestId, speechText: latestProgressSpeech })` (at most 1 directive per turn).
    - Always `clearTimeout(progressiveTimer)` in a `finally` block as soon as `gateway.ask()` settles.

### 5.3 Interaction Models Update (`packages/alexa-skill/skill-package/interactionModels/custom/*.json`)

In `es-ES.json`, `es-MX.json`, and `en-US.json`:
- Add `"codex"` and `"openclaw"` to the `AGENT_NAME` custom slot type values so `SwitchContextIntent` (*"cambia a Codex"*, *"switch to OpenClaw"*) recognizes them directly.
- Add natural samples to `ConfirmPinIntent`:
  - ES: `"confirmo con pin {pin}"`, `"pin {pin}"`, `"confirmo el pin {pin}"`, `"el pin es {pin}"`, `"código {pin}"`
  - EN: `"confirm with pin {pin}"`, `"pin {pin}"`, `"confirm pin {pin}"`, `"my pin is {pin}"`, `"code {pin}"`

---

## 6. `@any-agent-alexa/bridge-server` Specification

Extend `localApp` in `packages/bridge-server/src/app.ts` (loopback listener only; NEVER `publicApp`):

1. **`GET /api/approvals`:**
   - Query params: `?status=pending|approved|rejected|expired|cancelled&limit=20`.
   - Returns `{ approvals: PendingApprovalRecord[] }`.
2. **`POST /api/approvals/:id/resolve`:**
   - Body: `{ approved: boolean }`.
   - Validates `typeof request.body?.approved === "boolean"` (`400 { error: "invalid_body" }` otherwise).
   - Calls `await jobManager.resolveApprovalById(request.params.id, request.body.approved)`.
   - If `!result.found`: returns `404 { error: "not_found", approvalId: request.params.id }`.
   - Returns `200 { resolved: result.resolved, approval: result.approval, job: result.job }`.

---

## 7. `@any-agent-alexa/cli` Specification

### 7.1 `any-agent-alexa set-pin` (`packages/cli/src/commands/set-pin.ts`)

Command: `any-agent-alexa set-pin`
Flags:
- `-c, --config <path>`: path to `config.json`
- `--pin <digits>`: 4–8 digit PIN (for non-interactive setup/scripts)
- `--clear`: remove `pinHash` and `pinSalt` from `config.json`

Behavior:
1. Load raw JSON from `resolveConfigPath(options.configPath)`. If missing, return exit code `1` with actionable error.
2. If `--clear` is passed: delete `security.pinHash` and `security.pinSalt`, validate with `parseConfig`, write file back with `0600` permissions, and print confirmation.
3. If `--pin` is not passed and `process.stdin.isTTY`: prompt interactively for `"Enter 4-8 digit verbal PIN"`.
4. Validate `PIN_FORMAT_REGEX` (`^\d{4,8}$`). If invalid, print error and exit `1`.
5. Compute `{ pinHash, pinSalt } = hashPin(pin)`.
6. Update `config.security = { ...(config.security ?? {}), pinHash, pinSalt }`, validate with `parseConfig`, write atomically with mode `0600`, and print confirmation.

### 7.2 Updates to `init` and `doctor`

1. **`init` (`packages/cli/src/commands/init.ts`):**
   - Expand `AGENTS` to `["claude-code", "opencode", "codex", "hermes", "http-agent", "acp", "generic-cli"]`.
   - Add default templates for:
     - `"codex"`: `{ displayName: "Codex", aliases: ["codex"], driverConfig: {} }`
     - `"hermes"`: `{ displayName: "Hermes", aliases: ["hermes"], driverConfig: { hermesBinary: "hermes", transport: "acp" } }`
     - `"http-agent"`: `{ displayName: "HTTP Agent", aliases: ["http", "openclaw", "open claw"], driverConfig: { baseUrl: "http://127.0.0.1:8080", mode: "webhook" } }`
   - Support optional `--pin <digits>` flag in `init` so users can configure a verbal PIN during initialization.
2. **`doctor` (`packages/cli/src/commands/doctor.ts`):**
   - Update `security:confirm-write` check:
     - If any enabled agent or workspace uses `confirm-write`:
       - If `config.security.pinHash` and `config.security.pinSalt` are configured: status is `"pass"` (`"confirm-write enabled with verbal PIN configured: <agents>"`).
       - If PIN is NOT configured: status is `"fail"` (`"confirm-write is used by <agents>, but no verbal PIN is configured. Run 'any-agent-alexa set-pin'."`).
   - For `"hermes"` agents, report detected binary path, version, and transport (just like `"opencode"`).

---

## 8. Voice Catalog Additions (`en.json` & `es.json`)

Add the following keys to both `packages/core/src/voice/locales/en.json` and `es.json` (maintaining strict key and `{placeholder}` parity):

### `messages`
- `pinNotConfigured`:
  - EN: `"This agent requires a verbal PIN for write actions, but no PIN is configured. Run the set-pin command first."`
  - ES: `"Este agente requiere un PIN verbal para acciones de escritura, pero no hay ningún PIN configurado. Ejecuta primero el comando set-pin."`
- `pinRequiredPreflight`:
  - EN: `"This request for {agent} requires write permissions. Say: confirm with pin, followed by your code."`
  - ES: `"Esta petición para {agent} requiere permisos de escritura. Di: confirmo con pin, seguido de tu código."`
- `pinRequiredMidrun`:
  - EN: `"{agent} is asking for permission to modify files or run a command. Say: confirm with pin, followed by your code."`
  - ES: `"{agent} pide permiso para modificar archivos o ejecutar un comando. Di: confirmo con pin, seguido de tu código."`
- `pinInvalid`:
  - EN: `"Incorrect PIN. You have {remaining} attempts left."`
  - ES: `"PIN incorrecto. Te quedan {remaining} intentos."`
- `pinLockedOut`:
  - EN: `"Too many incorrect PIN attempts. The task was cancelled and PIN confirmation is temporarily locked."`
  - ES: `"Demasiados intentos de PIN incorrectos. La tarea se ha cancelado y la confirmación por PIN está bloqueada temporalmente."`
- `noPendingApproval`:
  - EN: `"There is no pending action waiting for PIN confirmation."`
  - ES: `"No hay ninguna acción pendiente esperando confirmación con PIN."`
- `approvalExpired`:
  - EN: `"The confirmation window expired and the task was cancelled. Please ask again."`
  - ES: `"El tiempo de confirmación ha expirado y la tarea fue cancelada. Vuelve a intentarlo."`
- `readOnlyWriteDenied`:
  - EN: `"The agent tried to perform a write action, which is blocked in read-only mode."`
  - ES: `"El agente intentó realizar una acción de escritura, lo cual está bloqueado en modo de solo lectura."`
- `statusNeedsApproval`:
  - EN: `"{agent} is waiting for your verbal PIN confirmation. Say: confirm with pin, followed by your code."`
  - ES: `"{agent} está esperando tu confirmación con PIN verbal. Di: confirmo con pin, seguido de tu código."`
- `progressiveWorking`:
  - EN: `"Asking {agent}, one moment."`
  - ES: `"Consultando a {agent}, un momento."`
- `progressTerminal`:
  - EN: `"{agent} is running a terminal command"`
  - ES: `"{agent} está ejecutando un comando en la terminal"`
- `progressRead`:
  - EN: `"{agent} is reading project files"`
  - ES: `"{agent} está leyendo archivos del proyecto"`
- `progressEdit`:
  - EN: `"{agent} is editing code"`
  - ES: `"{agent} está editando código"`
- `progressSearch`:
  - EN: `"{agent} is searching the project"`
  - ES: `"{agent} está buscando en el proyecto"`
- `progressWeb`:
  - EN: `"{agent} is checking the web"`
  - ES: `"{agent} está consultando la red"`
- `progressThink`:
  - EN: `"{agent} is analyzing the plan"`
  - ES: `"{agent} está analizando el plan"`
- `progressGeneric`:
  - EN: `"{agent} is using {tool}"`
  - ES: `"{agent} está usando {tool}"`
- `progressStepsSuffix`:
  - EN: `" ({count} steps so far)."`
  - ES: `" (lleva {count} pasos)."`
- `hermesBinaryNotFound`:
  - EN: `"I cannot find the Hermes binary. Install Hermes or check hermesBinary and run doctor."`
  - ES: `"No encuentro el binario de Hermes. Instala Hermes o revisa hermesBinary y ejecuta doctor."`
- `hermesVersionUnsupported`:
  - EN: `"Hermes is outdated. Update Hermes to version 0.23.0 or newer and run doctor."`
  - ES: `"La versión de Hermes no es compatible. Actualiza Hermes a la versión 0.23.0 o superior y ejecuta doctor."`
- `hermesNoProvider`:
  - EN: `"Hermes is not connected to any AI provider yet. Run hermes model in your terminal to sign in."`
  - ES: `"Hermes todavía no está conectado a ningún proveedor de IA. Ejecuta hermes model en tu terminal para iniciar sesión."`
- `httpAgentAuthFailed`:
  - EN: `"The remote HTTP agent rejected the credentials. Check the bearer token in your configuration."`
  - ES: `"El agente HTTP remoto rechazó las credenciales. Revisa el token en tu configuración."`

### `dialog`
- `confirmPinEmpty`:
  - EN: `"I did not catch the PIN. Say: confirm with pin, followed by your four digit code."`
  - ES: `"No he entendido el PIN. Di: confirmo con pin, seguido de tu código de cuatro dígitos."`
- `confirmPinReprompt`:
  - EN: `"For example: confirm with pin one two three four."`
  - ES: `"Por ejemplo: confirmo con pin uno dos tres cuatro."`

---

## 9. Required Offline Test Suite (`pnpm test`)

All tests MUST run 100% offline with zero live hardware or paid API calls:

| Package | Required Phase 2 Tests |
|---|---|
| `core` | **PIN & Policy:** `hashPin`/`verifyPin` (valid 4–8 digits, invalid formats, wrong PIN); `SqliteStore` v1→v2 migration, `pin_attempts` counter + lockout expiry, `pending_approvals` CRUD, `incrementJobToolProgress`. **Pre-flight & Mid-run Approvals:** `ask()` in `confirm-write` without PIN fails closed (`PIN_NOT_CONFIGURED`); `ask()` in `confirm-write` with PIN returns `needs_approval` + `confirmPin()` with right PIN runs driver and returns `completed`; `confirmPin()` with wrong PIN decrements remaining attempts and locks out on 3rd failure cancelling the job; mid-run `needs_approval` pauses driver, returns `needs_approval` immediately without waiting 5s, and `confirmPin()` calls `handle.respondApproval(id, true)` to finish; expired approval cancels job. **Live Narration & Level-1 VoiceFormatter:** `formatToolProgressSpeech` across tool categories and step counts in EN & ES; Level-1 `VoiceFormatter.formatForSpeechAsync` with mock `fetchImpl` (fast path skip for short text, successful LLM compression, timeout fallback to Level 0, HTTP 500 fallback to Level 0). |
| `drivers` | **`codex`:** mock Node JSONL subprocess testing `--sandbox read-only` vs `workspace-write`, `codex exec resume <id>`, `thread.started` -> `session_bound`, `command_execution`/`file_change` -> `progress`, `agent_message` + `turn.completed` -> `completed`, error handling, and `cancel()`. **`hermes`:** version check (`hermes acp --version` >= `0.23.0`, floor rejection, `~/.local/bin` discovery), ACP run with `<tool>: <preview>` normalization, `"Hermes is not connected to any AI provider yet."` -> `HERMES_NO_PROVIDER`, and `transport: "http"` delegation. **`http-agent`:** mock `fetchImpl` / ephemeral HTTP server testing `"webhook"`, `"runs"` (polling + progress + cancel), and `"openai-chat"` (OpenClaw compatible) plus `401` -> `HTTP_AGENT_AUTH_FAILED`. **`acp` & `opencode`:** mid-run `respondApproval(id, true/false)` test. |
| `alexa-skill` | `ConfirmPinIntent` handler tests (valid PIN, missing slot reprompt, wrong PIN, locked out) across `es-ES`, `es-MX`, `en-US`; `HttpProgressiveResponseClient` tests (sends `VoicePlayer.Speak` directive when `ask()` takes longer than `delayMs`, does not send when `ask()` finishes quickly, swallows network failures without breaking `ask()`); `skill-package` structural tests verifying `codex` and `openclaw` in `AGENT_NAME`. |
| `bridge-server` | `GET /api/approvals` and `POST /api/approvals/:id/resolve` (approve and reject flows, 404 on unknown ID, 400 on invalid body, bearer auth enforcement). |
| `cli` | `any-agent-alexa set-pin --pin 1234` and `--clear`; `init --non-interactive --agent codex --pin 1234`; `doctor` passing when `confirm-write` has a PIN and failing when `confirm-write` lacks a PIN. |

---

## 10. Architect Audit Checklist (Phase 2)

- [ ] **DAG Integrity:** `core` imports nothing from `drivers`, `alexa-skill`, `bridge-server`, or `cli`.
- [ ] **Build, Typecheck & Tests:** `pnpm build`, `pnpm typecheck`, and `pnpm test` pass 100% offline.
- [ ] **No Shell Injection:** `codex` and `hermes` drivers spawn with `{ shell: false }` and explicit argument arrays.
- [ ] **Hermes Version Check Safety:** `hermes` version detection runs `<binary> acp --version` (never bare `hermes --version`).
- [ ] **Fail-Closed PIN Gate:** `confirm-write` never executes a driver without either a valid PIN verification (`ConfirmPinIntent`) or an authenticated loopback Admin API resolution (`POST /api/approvals/:id/resolve`). Brute-force attempts lock out after `maxPinAttempts`.
- [ ] **Zero-Regression Wait-with-Budget:** Progressive Response errors or Level-1 LLM summarizer timeouts never cause an Alexa turn to exceed the 8-second Alexa timeout or throw an unhandled rejection.
