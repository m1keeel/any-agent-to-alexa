# Phase 1 Engineering Specification — `any-agent-to-alexa`

**Status:** Implemented (historical Phase 1 baseline; current state in [AGENTS.md](../AGENTS.md))
**Source of Truth:** [AGENTS.md](../AGENTS.md)  
**Target Phase:** Phase 1 (MVP Core: `User → Alexa → Bridge → Agent → Alexa`)

This specification defines the exact monorepo layout, module boundaries, TypeScript contracts, SQLite schema, Fastify HTTP surfaces, driver protocols, Alexa Skill package, CLI commands, security invariants, and test/audit criteria required to implement **Phase 1** of `any-agent-to-alexa`.

---

## 1. Locked Architectural Decisions (Phase 1)

All decisions below are final for Phase 1. Implementing agents MUST NOT deviate from them without explicit architect approval:

1. **Runtime & Language:** Node.js `>=22.13.0`, TypeScript `^5.7` (strict ESM, `"type": "module"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`).
2. **Monorepo & Tooling:** `pnpm` workspaces (`packages/*`) + `tsc -b` (TypeScript Project References) + `Vitest` for unit and integration tests. (No Turborepo in Phase 1.)
3. **HTTP Server (`bridge-server`):** **Fastify 5.x** with Pino structured logging and dual-listener isolation:
   - **Public Webhook Listener** (`server.host:server.port`, default `127.0.0.1:3456`): exposes ONLY `POST /alexa` and `GET /healthz`. Intended to sit behind Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy.
   - **Local Admin/Status Listener** (`localApi.host:localApi.port`, default `127.0.0.1:3457`): strictly loopback-only (`127.0.0.1` / `::1`) exposing `/api/*`. Physically separated from the tunnel ingress port so `/api/*` is never accidentally exposed to the public internet.
4. **Persistence (`core`):** Built-in Node.js **`node:sqlite`** (`DatabaseSync`) with WAL mode (`PRAGMA journal_mode = WAL;`). Zero native C++ (`node-gyp`) dependencies.
5. **Security Policy Scope (Phase 1):**
   - `read-only` (default) and `auto` modes are supported and enforced.
   - `confirm-write` is **blocked fail-closed** in Phase 1 (`POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1`) until the Phase 2 verbal PIN gate is built.
   - The `pending_approvals` SQLite table and `ConfirmPinIntent` stub handler MUST still be created so Phase 2 slots in cleanly.
6. **Alexa UX & Concurrency (Phase 1):**
   - Pure **Wait-with-Budget** (`5000 ms` default, configurable `1000–6500 ms`). No Alexa Progressive Response Directives API calls in Phase 1.
   - **Keep Session Open** (`shouldEndSession: false`) after normal conversational turns (`LaunchRequest`, `AskAgentIntent`, `SwitchContextIntent`, `NewConversationIntent`, `StatusIntent`, `ResultIntent`, `CancelIntent`, `ConfirmPinIntent`, `AMAZON.HelpIntent`, `AMAZON.FallbackIntent`) so users can ask follow-up questions immediately.
   - **Close Session** (`shouldEndSession: true`) on `AMAZON.StopIntent`, `AMAZON.CancelIntent`, `SessionEndedRequest`, and fatal/unauthorized responses.
   - **Session semantics across invocations:** `LaunchRequest` starts a new conversation (clears stored agent sessions when `sessions.resetOnLaunch` is `true`) but keeps `user_context.last_job_id`, so `ResultIntent` still works after re-opening the skill. `NewConversationIntent` clears both the agent sessions and `last_job_id`.
   - **Concurrency Limit:** Maximum **1 active job** (`queued` or `running`) per `(userId, agentId)`. A concurrent request for the same `(userId, agentId)` returns the active job's status rather than spawning a duplicate run.
7. **Configuration & Auth:**
   - Config file location: `~/.any-agent-alexa/config.json` (overridable via `--config <path>` CLI flag or `ANY_AGENT_ALEXA_CONFIG` environment variable), validated strictly with **Zod**.
   - `POST /alexa` is authenticated via Alexa cryptographic signature verification + timestamp tolerance + `applicationId` match + `allowedUserIds` allowlist (fail-closed).

### Explicitly Out of Scope (Strict YAGNI for Phase 1)
Do NOT implement in Phase 1:
- `codex` driver, `hermes` / `http-agent` driver.
- Verbal PIN verification flow (`confirm-write` approval workflow).
- Level-1 LLM `VoiceFormatter` summarizer.
- Alexa Progressive Response (`VoicePlayer.Speak` Directive API).
- Outbound notifications (Telegram, ntfy, push).
- Reverse `alexa-mcp` server.
- Centralized WebSocket Relay + OAuth 2.0 Account Linking.
- `any-agent-alexa pair` CLI command.

---

## 2. Monorepo Structure & Dependency DAG

```text
any-agent-to-alexa/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── tsconfig.json
├── vitest.config.ts
├── docs/
│   └── SPEC-phase1.md
├── packages/
│   ├── core/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── config/
│   │       ├── contracts/
│   │       ├── storage/
│   │       ├── router/
│   │       ├── jobs/
│   │       ├── policy/
│   │       └── voice/
│   ├── drivers/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── registry.ts
│   │       ├── shared/
│   │       ├── claude-code/
│   │       ├── acp/
│   │       ├── opencode/
│   │       └── generic-cli/
│   ├── alexa-skill/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── skill-package/
│   │   │   ├── skill.json
│   │   │   └── interactionModels/
│   │   │       └── custom/
│   │   │           ├── es-ES.json
│   │   │           ├── es-MX.json
│   │   │           └── en-US.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── verifier.ts
│   │       ├── i18n.ts
│   │       ├── handlers/
│   │       └── skill.ts
│   ├── bridge-server/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── app.ts
│   │       ├── routes/
│   │       └── gateway.ts
│   └── cli/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts
│           └── commands/
│               ├── init.ts
│               ├── start.ts
│               └── doctor.ts
└── tests/
    └── fixtures/
```

### Strict Dependency DAG

```text
cli ──▶ bridge-server ──▶ alexa-skill ──▶ core
                     ├──▶ drivers     ──▶ core
```

- `@any-agent-alexa/core`: MUST ONLY depend on `zod` and Node.js built-ins (`node:*`). Zero imports from `drivers`, `alexa-skill`, `bridge-server`, or `cli`.
- `@any-agent-alexa/drivers`: MUST ONLY depend on `@any-agent-alexa/core` (`workspace:*`), `zod`, and driver-specific libraries/built-ins. MUST NOT import from `alexa-skill` or `bridge-server`.
- `@any-agent-alexa/alexa-skill`: MUST ONLY depend on `@any-agent-alexa/core` (`workspace:*`), `ask-sdk-core`, `ask-sdk-model`, and `ask-sdk-express-adapter`. MUST NOT contain driver-specific logic or import `drivers`.
- `@any-agent-alexa/bridge-server`: Wires `core`, `drivers`, and `alexa-skill` on top of `fastify`.
- `@any-agent-alexa/cli`: Exposes `any-agent-alexa` binary (`init`, `start`, `doctor`).

### Root Tooling Configuration

- **`package.json` (root):**
  - `"private": true`, `"type": "module"`, `"engines": { "node": ">=22.13.0", "pnpm": ">=9.0.0" }`
  - Scripts:
    - `"build": "tsc -b"`
    - `"typecheck": "pnpm -r exec tsc --noEmit"`
    - `"test": "vitest run"`
    - `"test:watch": "vitest"`
    - `"clean": "pnpm -r exec rm -rf dist *.tsbuildinfo"`
- **`pnpm-workspace.yaml`:** `packages: ["packages/*"]`
- **`tsconfig.base.json`:**
  - `target: "ES2023"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`
  - `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`
  - `verbatimModuleSyntax: true`, `isolatedModules: true`
  - `declaration: true`, `declarationMap: true`, `sourceMap: true`, `composite: true`
  - `skipLibCheck: true`
- **Package `package.json` convention:**
  - `"type": "module"`
  - `"main": "./dist/index.js"`, `"types": "./dist/index.d.ts"`
  - `"exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } }`
  - Every internal import MUST use explicit `.js` extensions (e.g., `import { ... } from "./types.js"`) as required by `NodeNext`.

---

## 3. `@any-agent-alexa/core` Specification

### 3.1 Driver & Domain Contracts (`src/contracts/`)

Implement the exact driver contract from [AGENTS.md §5](../AGENTS.md):

```ts
export type SecurityMode = "read-only" | "confirm-write" | "auto";

export interface AgentCapabilities {
  streaming: boolean;
  resumeSession: boolean;
  cancel: boolean;
  readOnlyFlag: boolean;
  approvalGate: boolean;
}

export interface RunInput {
  runId: string;
  prompt: string;
  cwd?: string;
  externalSessionId?: string;
  securityMode: SecurityMode;
  timeoutMs?: number;
}

export type NormalizedEvent =
  | { type: "session_bound"; externalSessionId: string }
  | { type: "progress"; summary: string; toolName?: string }
  | { type: "needs_approval"; approvalId: string; summary: string }
  | { type: "completed"; rawText: string; spokenSummary?: string }
  | { type: "error"; code: string; message: string; recoverable: boolean };

export interface RunHandle {
  cancel(): Promise<void>;
  respondApproval?(approvalId: string, approved: boolean): Promise<void>;
}

export interface HealthcheckResult {
  ok: boolean;
  detail?: string;
}

export interface AgentDriver {
  readonly kind: string;
  readonly capabilities: AgentCapabilities;
  healthcheck(config: Record<string, unknown>): Promise<HealthcheckResult>;
  startRun(
    input: RunInput,
    config: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void
  ): Promise<RunHandle>;
}
```

#### Bridge Gateway Contract (`BridgeGateway`)
Used by `alexa-skill` so it remains completely decoupled from `core` internals and concrete drivers:

```ts
export type SupportedLocale = "es-ES" | "es-MX" | "en-US";

export interface AskBridgeInput {
  userId: string;
  locale: string;
  query: string;
  agentHint?: string;
  workspaceHint?: string;
}

export interface AskBridgeResult {
  outcome: "completed" | "pending" | "already_running" | "rejected" | "error";
  jobId?: string;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface SwitchContextInput {
  userId: string;
  locale: string;
  agentHint?: string;
  workspaceHint?: string;
}

export interface SwitchContextResult {
  ok: boolean;
  agentId?: string;
  agentDisplayName?: string;
  workspaceId?: string;
  workspaceDisplayName?: string;
  speechText: string;
  errorCode?: string;
}

export interface JobStatusResult {
  found: boolean;
  jobId?: string;
  status?: JobStatus;
  agentDisplayName?: string;
  progressSummary?: string;
  speechText: string;
}

export interface JobCancelResult {
  cancelled: boolean;
  jobId?: string;
  speechText: string;
}

export interface BridgeGateway {
  ask(input: AskBridgeInput): Promise<AskBridgeResult>;
  switchContext(input: SwitchContextInput): Promise<SwitchContextResult>;
  getStatus(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  getResult(userId: string, locale: string, jobId?: string): Promise<JobStatusResult>;
  cancel(userId: string, locale: string, jobId?: string): Promise<JobCancelResult>;
}
```

#### Job & Storage Types

```ts
export type JobStatus =
  | "queued"
  | "running"
  | "needs_approval"
  | "completed"
  | "failed"
  | "cancelled";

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
  rawResult: string | null;
  spokenResult: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
```

### 3.2 Configuration Schema & Loader (`src/config/`)

Config path resolution order:
1. Explicit path argument (`--config <path>`)
2. `process.env.ANY_AGENT_ALEXA_CONFIG`
3. Default `~/.any-agent-alexa/config.json`

Zod schema (`BridgeConfigSchema`):

- `version`: literal `1`
- `server`:
  - `host`: `string` (default `"127.0.0.1"`)
  - `port`: `number` int `1..65535` (default `3456`)
- `localApi`:
  - `enabled`: `boolean` (default `true`)
  - `host`: `string` restricted via Zod refinement to `"127.0.0.1"` or `"::1"` or `"localhost"` (fail-closed if non-loopback) (default `"127.0.0.1"`)
  - `port`: `number` int `1..65535` (default `3457`, MUST NOT equal `server.port`)
  - `token`: `string` optional (min length 16 if set; if set, `/api/*` requires `Authorization: Bearer <token>`)
- `alexa`:
  - `applicationId`: `string` (non-empty `amzn1.ask.skill...` or valid string)
  - `allowedUserIds`: `string[]` (min 1 non-empty entry)
  - `defaultLocale`: `"es-ES" | "es-MX" | "en-US"` (default `"es-ES"`)
  - `syncBudgetMs`: `number` int `1000..6500` (default `5000`)
  - `devBypassSignature`: `boolean` (default `false`)
- `storage`:
  - `dbPath`: `string` (default `"~/.any-agent-alexa/bridge.db"`, `~` expanded via `os.homedir()`)
- `defaults`:
  - `agentId`: `string` optional
  - `workspaceId`: `string` optional
  - `securityMode`: `"read-only" | "confirm-write" | "auto"` (default `"read-only"`)
  - `jobTimeoutMs`: `number` int `5000..1800000` (default `300000`)
- `voice`:
  - `maxSpokenChars`: `number` int `100..2000` (default `600`)
  - `maxSentences`: `number` int `1..10` (default `3`)
  - `includePromptHint`: `boolean` (default `true`)
- `sessions`:
  - `resetOnLaunch`: `boolean` (default `true`) — clear the user's stored agent sessions on every `LaunchRequest`, keeping `last_job_id`.
  - `ttlMs`: `number` int `0..2592000000` (default `0`, units: milliseconds, maximum 30 days) — maximum inactivity for a stored agent session. `0` disables expiry; the check is lazy, with no background timers.
- `agents`: `Record<string, { driver: "acp" | "claude-code" | "opencode" | "generic-cli"; displayName: string; aliases: string[]; securityMode?: SecurityMode; enabled: boolean; driverConfig: Record<string, unknown> }>`
- `workspaces`: `Record<string, { path: string; displayName: string; aliases: string[]; defaultAgentId?: string; securityModeOverrides?: Record<string, SecurityMode> }>`

**Fail-Closed Config Validation Rules:**
1. If `process.env.NODE_ENV === "production"` and `alexa.devBypassSignature === true`: throw `ConfigError("CONFIG_DEV_BYPASS_FORBIDDEN_IN_PROD")`.
2. If `alexa.applicationId.trim() === ""` or `alexa.allowedUserIds.length === 0`: reject in Zod schema (fail-closed).
3. If `defaults.agentId` is set and not present in `agents`: reject in Zod `superRefine`.
4. If `defaults.workspaceId` is set and not present in `workspaces`: reject in Zod `superRefine`.
5. Each `workspaces[id].defaultAgentId` (if set) and keys of `securityModeOverrides` MUST reference valid `agents` keys.

### 3.3 SQLite Persistence (`src/storage/`)

Uses `import { DatabaseSync } from "node:sqlite"`. Opens DB directory recursively (`fs.mkdirSync(..., { recursive: true })`), executes:

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

**Schema Migration v1:**

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  workspace_id TEXT,
  external_session_id TEXT,
  prompt TEXT NOT NULL,
  security_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_summary TEXT,
  last_tool_name TEXT,
  raw_result TEXT,
  spoken_result TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_user_status ON jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_user_agent_status ON jobs(user_id, agent_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL, -- empty string '' represents global/no workspace
  external_session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, agent_id, workspace_id)
);

CREATE TABLE IF NOT EXISTS user_context (
  user_id TEXT PRIMARY KEY,
  active_agent_id TEXT,
  active_workspace_id TEXT,
  last_job_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  user_id TEXT NOT NULL,
  intent_name TEXT NOT NULL,
  agent_id TEXT,
  workspace_id TEXT,
  job_id TEXT,
  action TEXT NOT NULL,
  security_mode TEXT,
  outcome TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);
```

**Startup Crash Recovery (`recoverInterruptedJobs()`):**
On store initialization, update any `jobs` with `status IN ('queued', 'running')` to `status = 'failed'`, `error_code = 'DAEMON_RESTARTED'`, `error_message = 'Job interrupted by bridge daemon restart'`, `updated_at = now`, `completed_at = now`.

**Session reset helpers (`src/storage/`):**

- `getSessionRecord(userId, agentId, workspaceId)` returns the `externalSessionId` plus its `updatedAt` so `JobManager` can apply the lazy TTL.
- `clearSessionsForUser(userId)` deletes only that user's `sessions` rows and returns the count. Other users, jobs, results and `user_context` are untouched.
- `clearUserSession(userId, agentId, workspaceId)` deletes one concrete row (used when a session expires).
- `clearLastJob(userId)` sets `user_context.last_job_id = NULL` without deleting jobs or stored results; returns whether a non-null pointer was cleared.

### 3.4 Router (`AgentWorkspaceResolver`, `src/router/`)

Resolves spoken agent names and workspace/project names against configured `agents` and `workspaces`, handling speech-to-text noise.

- **Normalization helper `normalizeSpokenTerm(input: string): string`:**
  1. `.normalize("NFD").replace(/\p{Diacritic}/gu, "")`
  2. `.toLowerCase()`
  3. Replace punctuation/hyphens/underscores with spaces, collapse whitespace, trim.
- **Matching order for a spoken hint (`agentHint` or `workspaceHint`):**
  1. Exact normalized match against `id`, `displayName`, or any `aliases` entry.
  2. Compact match (remove spaces, e.g., `"open code"` -> `"opencode"`).
  3. Fuzzy match via Damerau-Levenshtein / Levenshtein distance: accept best candidate if `distance <= 2` (for normalized strings length `>= 5`) or `similarity >= 0.72` (`1 - distance / maxLen`). If tied, return `AMBIGUOUS_MATCH`.
  4. If hint was explicitly provided by the user and matches nothing, return `{ ok: false, errorCode: "AGENT_NOT_FOUND" | "WORKSPACE_NOT_FOUND" }` — NEVER silently route to a different agent when the user explicitly named one!
- **Context Fallback (only when hint is omitted):**
  - Agent resolution order:
    1. Explicit `agentHint`
    2. `user_context.active_agent_id` (if still enabled in config)
    3. Resolved workspace's `defaultAgentId` (if enabled)
    4. `config.defaults.agentId` (if enabled)
    5. Single enabled agent in `config.agents` (if exactly 1 enabled agent exists)
    6. Otherwise fail with `AGENT_NOT_SPECIFIED`.
  - Workspace resolution order:
    1. Explicit `workspaceHint`
    2. `user_context.active_workspace_id` (if still exists in config)
    3. `config.defaults.workspaceId`
    4. `null` (allowed for general/non-workspace agents; drivers run with `cwd: undefined` unless required).
- When resolution succeeds on `ask` or `switchContext`, persist updated `active_agent_id` and `active_workspace_id` in `user_context`.

#### 3.4.1 Spoken Agent Extraction (`src/router/agent-hint.ts`)

Because the Alexa interaction model uses a single `AMAZON.SearchQuery` slot, the agent name is part of the transcript. `extractAgentHint(transcript, agents)` returns `{ agentHint?, prompt }` and never throws:

1. Match only a **leading** agent name against every configured agent (`id`, `displayName`, `aliases`). Disabled agents are included so explicitly naming one fails closed with `AGENT_NOT_FOUND` instead of silently routing to the active/default agent.
2. Tolerate leading connectors/noise (`a`, `al`, `con`, `para`, `que`, `to`, `for`, `the`), commas and quotes. After the agent, strip separators and the linking words `que`, `to`, `for`.
3. Multi-word names must match exactly or compactly (`"open code"` → `OpenCode`); the resolver's fuzzy threshold is applied only to a single leading token. Common words (`about`, `que`, `the`, `esto`, `eso`, …) never fuzzy-match an agent.
4. If no agent matches, return the original transcript untouched. The prompt that reaches the driver is the cleaned remainder, never the transcript with the agent name.

`JobManager.parseAgentPrompt()` exposes the parser to `alexa-skill`; the handler passes the resulting `agentHint` and clean prompt to `gateway.ask()`, and the normal resolver persists active context exactly like `SwitchContextIntent`.

### 3.5 Policy Engine (`src/policy/`)

`resolveEffectiveSecurityMode(config, agentId, workspaceId): SecurityMode`:
1. `workspaceId && config.workspaces[workspaceId]?.securityModeOverrides?.[agentId]`
2. `config.agents[agentId]?.securityMode`
3. `config.defaults.securityMode`
4. `"read-only"`

`assertPhase1PolicyAllowed(mode: SecurityMode)`:
- If `mode === "confirm-write"`, throw `PolicyError("POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1", "confirm-write mode requires Phase 2 verbal PIN confirmation and is blocked in Phase 1.")`.
- Only `"read-only"` and `"auto"` may proceed to driver execution.

### 3.6 `JobManager` & Wait-with-Budget (`src/jobs/`)

Coordinates `Router`, `PolicyEngine`, `DriverRegistry`, `SqliteStore`, and `VoiceFormatter`:

1. **Active Job Check:** Query `store.findActiveJob(userId, agentId)`. If found, return `{ outcome: "already_running", jobId, ... }` without starting a new run.
2. **Policy Gate:** Resolve `securityMode`. If `confirm-write`, write `audit_logs` (`outcome: "denied"`), return `{ outcome: "rejected", errorCode: "POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1", speechText: ... }`.
3. **Create Job:** Generate UUID (`crypto.randomUUID()`), insert `jobs` (`status: "queued"`), update `user_context.last_job_id`, write `audit_logs`.
4. **Build Prompt:** If `config.voice.includePromptHint`, wrap prompt via `VoiceFormatter.buildPrompt(query, locale)`.
5. **Start Driver Run:**
   - Look up `externalSessionId` from `sessions` for `(userId, agentId, workspaceId ?? "")`. If `sessions.ttlMs > 0` and `updated_at` is older than the TTL (or unparsable), delete that row and start a fresh agent session. The check is lazy, at ask time, with no background timers.
   - Update job `status = "running"`.
   - Start timeout timer (`config.defaults.jobTimeoutMs`) that calls `handle.cancel()` and marks job `failed` (`JOB_TIMEOUT`) if exceeded.
   - Pass `emit(event)` callback handling:
     - `session_bound`: `store.upsertSession(...)` + `store.updateJobSessionId(...)`.
     - `progress`: `store.updateJobProgress(jobId, event.summary, event.toolName)`.
     - `needs_approval`: In Phase 1, immediately call `handle.cancel().catch(() => {})` and transition job to `failed` (`APPROVAL_REQUIRED_UNSUPPORTED_IN_PHASE1`) — fail-closed!
     - `completed`: Clear timeout timer, format `spokenSummary` via `VoiceFormatter.formatForSpeech(event.rawText, event.spokenSummary)`, update job `status = "completed"`, `raw_result`, `spoken_result`, `completed_at`, write `audit_logs`, resolve completion promise.
     - `error`: Clear timeout timer, update job `status = "failed"`, `error_code`, `error_message`, `completed_at`, write `audit_logs`, resolve completion promise.
   - If `driver.startRun(...)` throws synchronously/rejects, catch and mark job `failed` (`DRIVER_START_FAILED`).
6. **Wait-with-Budget (`config.alexa.syncBudgetMs`, default `5000 ms`):**
   - Race the job's completion promise against a `syncBudgetMs` timer (`clearTimeout` immediately if completion wins).
   - If completed within budget: return `{ outcome: "completed", speechText: job.spokenResult, ... }`.
   - If failed within budget: return `{ outcome: "error", errorCode, speechText: localizedErrorSpeech, ... }`.
   - If timer wins: return `{ outcome: "pending", jobId, speechText: localizedPendingAck, ... }` while the run continues in the background.
7. **`getStatus(userId, locale, jobId?)`:**
   - Resolves `jobId ?? userContext.lastJobId`, strictly verifying `job.userId === userId`.
   - If `running`/`queued`: speaks `progressSummary` if present, else a localized working message.
   - If `completed`: speaks `spokenResult` (same short summary).
   - If `failed`/`cancelled`: speaks localized status + safe error message.
8. **`getResult(userId, locale, jobId?)`:**
   - Resolves `jobId ?? userContext.lastJobId` (scoped to `userId`).
   - If `completed`: speaks `spokenResult`. If still running: speaks current status + tells user to wait a moment.
9. **`cancel(userId, locale, jobId?)`:**
   - Resolves target active job (scoped to `userId`).
   - Calls active `RunHandle.cancel()` if in memory, clears timeout timer, sets job `status = "cancelled"`, `completed_at = now`, logs audit entry.
10. **`shutdown()`:**
    - Cancels all in-memory `RunHandle`s gracefully on SIGINT/SIGTERM before closing SQLite.
11. **`parseAgentPrompt(transcript)` / `startConversation(userId)` / `newConversation(userId)`:**
    - `parseAgentPrompt` delegates to `extractAgentHint` (see §3.4.1).
    - `startConversation` clears the user's `sessions` rows only when `sessions.resetOnLaunch` is `true`; `last_job_id` is preserved.
    - `newConversation` clears the user's `sessions` rows and `last_job_id`, leaving `jobs` and stored results intact.

### 3.7 `VoiceFormatter` (Level 0, `src/voice/`)

Pure deterministic formatter (zero external LLM calls):

- **`buildPrompt(userPrompt: string, locale: string): string`:**
  - Prepends/appends a concise voice-output instruction tailored to `es-*` or `en-*`:
    - Instructs the agent to answer in plain spoken prose (1–3 short sentences, no markdown, no code blocks, no raw URLs or full file paths) unless asked for raw detail.
- **`formatForSpeech(rawText: string, preFormattedSummary?: string): string`:**
  1. Take `preFormattedSummary?.trim() || rawText`.
  2. Remove fenced code blocks (```` ```[\s\S]*?``` ````). If the entire message was code, replace with `"He generado un bloque de código. Consúltalo en el historial de tareas."` (or English equivalent when locale passed).
  3. Strip inline backticks (`` `foo` `` -> `foo`), markdown links (`[label](url)` -> `label`), markdown headers (`# `), bold/italic markers (`**`, `__`, `*`), bullet prefixes (`- `, `* `, `1. `), and horizontal rules.
  4. Replace bare URLs (`https?://\S+`) with just hostname or `"un enlace"`.
  5. Shorten Unix/Windows file paths with `>= 3` segments (`/Users/mikel/dev/repo/src/app.ts` -> `app.ts`).
  6. Collapse multiple newlines/spaces into single spaces.
  7. Split into sentences and clamp to `maxSentences` (default `3`) and `maxSpokenChars` (default `600`) on word/sentence boundary without cutting mid-word (`...`).

---

## 4. `@any-agent-alexa/drivers` Specification

### 4.1 Security & Subprocess Invariants

Every subprocess-spawning driver (`claude-code`, `acp`, `generic-cli`) MUST:
1. Spawn ONLY with `child_process.spawn(command, args, { cwd, shell: false, env, stdio })`. **NEVER** use `shell: true`, `exec`, or `/bin/sh -c`.
2. Validate `cwd` (if provided) exists and is a directory (`fs.statSync(cwd).isDirectory()`) before spawning; fail with `INVALID_WORKSPACE_PATH` otherwise.
3. Strip sensitive bridge-internal env vars if needed and merge only explicitly configured `driverConfig.env`.
4. Implement `cancel()` idempotently: signal graceful stop (`SIGTERM` or protocol cancel), wait `3000 ms`, then `SIGKILL` if process is still alive.
5. Guard against emitting events after completion/cancellation (`settled` boolean flag).

### 4.2 `DriverRegistry` (`src/registry.ts`)

Registers `"claude-code"`, `"acp"`, `"opencode"`, `"generic-cli"`, validates each `agent.driverConfig` using its driver-specific Zod schema at startup/doctor time, and exposes `getDriver(kind)` + `validateDriverConfig(kind, config)`.

### 4.3 `claude-code` Driver (`src/claude-code/`)

- **Config Schema (`ClaudeCodeConfigSchema`):**
  - `command`: `string` (default `"claude"`)
  - `model`: `string` optional
  - `extraArgs`: `string[]` (default `[]`)
  - `autoPermissionMode`: `"bypassPermissions" | "acceptEdits" | "dontAsk"` (default `"bypassPermissions"`)
  - `env`: `Record<string, string>` optional
- **Capabilities:** `{ streaming: true, resumeSession: true, cancel: true, readOnlyFlag: true, approvalGate: false }`.
- **Spawn Args:**
  - Base: `["-p", input.prompt, "--output-format", "stream-json", "--verbose"]`
  - If `input.externalSessionId`: add `["--resume", input.externalSessionId]`
  - If `input.securityMode === "read-only"`: add `["--permission-mode", "plan"]`
  - If `input.securityMode === "auto"`: add `["--permission-mode", config.autoPermissionMode]`
  - If `config.model`: add `["--model", config.model]`
  - Append `config.extraArgs`
- **NDJSON Parsing (line-buffered `stdout`):**
  - Safely parse each non-empty JSON line (ignore malformed non-JSON lines without crashing, logging debug warning).
  - If `obj.session_id` (string) is present and not yet emitted: emit `{ type: "session_bound", externalSessionId: obj.session_id }`.
  - If `obj.type === "assistant"` and `obj.message?.content` contains items with `type === "tool_use"`: emit `{ type: "progress", toolName: item.name, summary: "Using " + item.name }`.
  - If `obj.type === "assistant"` and `type === "text"`: keep latest assistant text fallback.
  - If `obj.type === "result"`:
    - If `obj.is_error === true` or `obj.subtype?.startsWith("error")`: emit `{ type: "error", code: "CLAUDE_RUN_ERROR", message: obj.result || "Claude execution failed", recoverable: false }`.
    - Else: emit `{ type: "completed", rawText: obj.result ?? lastAssistantText ?? "" }`.
  - On process `close(code)`: if not yet settled, emit `error` with `code: "CLAUDE_EXIT_" + code` and captured `stderr` tail (truncated to 500 chars).
- **`healthcheck`:** Runs `spawn(command, ["--version"], { shell: false })` with `3000 ms` timeout; `ok: true` if exit `0`, else `ok: false` with stderr/spawn error detail.

### 4.4 `acp` Driver (`src/acp/`)

Implements an ACP v1 JSON-RPC 2.0 client over `stdio` (newline-delimited JSON messages on `stdin`/`stdout`):

- **Config Schema (`AcpConfigSchema`):**
  - `command`: `string` (required, non-empty)
  - `args`: `string[]` (default `[]`)
  - `env`: `Record<string, string>` optional
  - `mcpServers`: array of `{ name: string; command: string; args: string[]; env?: Array<{ name: string; value: string }> }` (default `[]`)
  - `initTimeoutMs`: `number` (default `10000`)
- **Capabilities:** `{ streaming: true, resumeSession: true, cancel: true, readOnlyFlag: false, approvalGate: true }`.
- **Protocol Sequence:**
  1. Spawn `command` with `args` (`shell: false`, `cwd: input.cwd`).
  2. Send `initialize` request (`jsonrpc: "2.0"`, `id: 1`, `method: "initialize"`, `params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "any-agent-to-alexa", version: "0.1.0" } }`).
  3. Inspect `result.agentCapabilities`:
     - If `input.externalSessionId` and `agentCapabilities?.sessionCapabilities?.resume`: call `session/resume` `{ sessionId: input.externalSessionId, cwd }`.
     - Else if `input.externalSessionId` and `agentCapabilities?.loadSession`: call `session/load` `{ sessionId: input.externalSessionId, cwd, mcpServers }`.
       - If the agent answers `-32602` with `error.data === { sessionId, cwd }` (OpenCode 2.x refuses a session from another folder), the session is not resumable here: fall through to `session/new` without emitting an error or a binding for the old session.
     - Else: call `session/new` `{ cwd: resolvedAbsoluteCwd, mcpServers }` -> emit `{ type: "session_bound", externalSessionId: res.sessionId }`.
     - Note: All paths sent in ACP params MUST be absolute (`path.resolve(input.cwd ?? process.cwd())`).
  4. Send `session/prompt` request: `{ sessionId, prompt: [{ type: "text", text: input.prompt }] }`.
  5. Handle server-to-client **notifications**:
     - `session/update`:
       - `update.sessionUpdate === "agent_message_chunk"` (or text content chunk): append text to output buffer.
       - `update.sessionUpdate === "tool_call"` or `"tool_call_update"`: emit `{ type: "progress", toolName: update.title ?? update.kind, summary: update.title ?? "Running tool" }`.
       - `update.sessionUpdate === "session_info_update"` with `_meta["opencode/retry"]` (non-null): emit a short retry `progress` event. Other OpenCode metadata is ignored.
     - Unknown notification methods and unknown `sessionUpdate` values are ignored safely (no `error` event, no process failure).
  6. Handle server-to-client **requests** (`id !== undefined`):
     - `session/request_permission`:
       - If `input.securityMode === "auto"`: respond choosing the first `allow_once` or `allow_always` option (`{ outcome: { outcome: "selected", optionId } }`).
       - If `input.securityMode === "read-only"`:
         - If `toolCall?.kind === "read"` or `"search"` or `"think"`, allow once if an allow option exists;
         - Otherwise respond with `reject_once` / `cancelled` AND emit `{ type: "needs_approval", approvalId: String(req.id), summary: toolCall?.title ?? "Write/execute permission requested" }` (causing `JobManager` in Phase 1 to fail-closed and cancel cleanly).
     - Any unknown server request: respond with JSON-RPC `-32601` (`Method not found`).
  7. On `session/prompt` response:
     - `stopReason === "end_turn"` -> emit `{ type: "completed", rawText: accumulatedText }`.
     - `stopReason === "cancelled"` -> emit `{ type: "error", code: "ACP_CANCELLED", message: "Turn cancelled", recoverable: true }`.
     - Provider limit failures (`provider.rate-limit`, `provider.quota`, `provider.free-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.chatgpt-limit`, `provider.go-limit`) -> emit `{ type: "error", code: "OPENCODE_PROVIDER_LIMIT" | "OPENCODE_FREE_MODEL_REFUSED", recoverable: true, message }` with an actionable retry/plan/credits hint. Free-model training refusals use `OPENCODE_FREE_MODEL_REFUSED` and point at a paid model in `opencode.json`.
     - Other `stopReason` (`max_tokens`, `refusal`, etc.) -> emit `{ type: "completed", rawText: accumulatedText || ("Stopped: " + stopReason) }`.
  8. **OpenCode 2.x dialect scope (minimal):** `session/load` other-folder refusal, retry metadata and provider quota/rate-limit errors are supported. Child sessions (`opencode/session/child_update`), compaction (`opencode/compaction`), config-dir instruction delivery and model discovery are explicitly **out of scope**: they are chat/UI features with no value for headless voice turns. Unknown metadata/notifications from those features must be ignored safely.
  9. On `handle.cancel()`: send JSON-RPC notification `{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }`, wait `1500 ms`, then `SIGTERM` -> `SIGKILL`. Close child process after turn ends.
- **`healthcheck`:** Verify `command` binary is executable / resolvable (e.g., `command -v` / `fs.access` or quick `initialize` + immediate exit if `--version` isn't standard across ACP binaries; let's specify configurable `healthcheckArgs?: string[]`, defaulting to checking binary exists in `PATH` or filesystem + executable bit). The reusable `initializeAcp()` helper performs a bounded `initialize` handshake and always terminates the child; OpenCode 2.x uses it for its healthcheck.

### 4.5 `opencode` Driver (`src/opencode/`)

One driver, two transports: **HTTP + SSE for OpenCode 1.x** and the existing **ACP driver for OpenCode 2.x** (`<binary> acp`). The driver detects the installed version and selects the transport before touching the network, so 2.x is never silently called through the obsolete 1.x HTTP API.

- **Config Schema (`OpenCodeConfigSchema`):**
  - `baseUrl`: `string` URL (default `"http://127.0.0.1:4096"`, HTTP transport only)
  - `directory`: `string` optional (HTTP `x-opencode-directory` header; ACP uses the workspace `cwd`)
  - `auth`: `{ username?: string; password?: string; bearerToken?: string }` optional (HTTP only)
  - `agent`: `string` optional (HTTP only)
  - `model`: `{ providerID: string; modelID: string }` optional (HTTP only)
  - `opencodeBinary`: `string` default `"opencode"`; accepts the installer's `opencode2` 2.x alias.
  - `version`: `"auto" | "1" | "2"` default `"auto"`.
  - `transport`: `"auto" | "http" | "acp"` default `"auto"`.
  - `env`: `Record<string, string>` optional extra env for the ACP subprocess.
  - `acpInitTimeoutMs`: `number` int positive default `10000` for ACP launch/healthcheck.
- **Version detection (`src/opencode/version.ts`):** run `<opencodeBinary> --version` (`shell: false`, 3000 ms timeout), parse local semver including `v` prefixes and prereleases, and compare without an external dependency. Floors: **1.x >= `1.18.31`**, **2.x >= `2.0.14`**. Missing/unknown/below-floor versions fail closed.
- **Transport matrix (implemented in `selection.ts`):**

  | `version` | Installed | `transport` | Result |
  |---|---|---|---|
  | `auto` | 1.x | `auto` | HTTP+SSE |
  | `auto` | 2.x | `auto` | ACP |
  | `1` | 1.x | `auto` / `http` | HTTP+SSE |
  | `1` | 1.x | `acp` | ACP |
  | `1` | 2.x | any | `OPENCODE_VERSION_MISMATCH` |
  | `2` | 1.x | any | `OPENCODE_VERSION_MISMATCH` |
  | any | 2.x | `http` | `OPENCODE_TRANSPORT_MISMATCH` |
  | any | any supported | `acp` | ACP |

  The selection result is `{ binary, version, major, transport, reason }` and is reused by `doctor` and logs.
- **Execution Flow:**
  1. Parse config and run version detection; reject unsupported versions/conflicts with a stable code.
  2. **HTTP (1.x):** existing flow: `POST /session` -> bind; `GET /event` with `AbortController` and `text/event-stream` validation; `POST /session/{id}/prompt_async`; SSE `message.part.updated` text/tool handling, `permission.updated`/`permission.asked`, `session.idle`, `session.error`; cancel via SSE abort + `POST /session/{id}/abort`. A `200 text/html` response or a `401/403` is reported as `OPENCODE_TRANSPORT_MISMATCH` / `OPENCODE_HTTP_AUTH_FAILED`, never treated as success.
  3. **ACP (2.x or `transport: "acp"`):** delegate to the existing `AcpDriver` with `command = opencodeBinary`, `args = ["acp"]`, and mandatory env `OPENCODE_CLIENT=acp`, `OPENCODE_ENABLE_QUESTION_TOOL=false` (user `env` cannot override those). No model/agent flags are passed: OpenCode ACP reads the model from the project/global `opencode.json`. Cancel, permissions, process termination and the v2 dialect behavior are exactly the ACP driver's.
- **`healthcheck`:**
  - 1.x: `GET {baseUrl}/global/health` (fallback `GET {baseUrl}/session`) with `3000 ms` timeout, auth headers and content-type validation.
  - 2.x: bounded ACP `initialize` handshake (max 5000 ms) with clean child termination. Missing binaries return an actionable detail.
- **Stable error codes:** `OPENCODE_VERSION_UNSUPPORTED`, `OPENCODE_VERSION_MISMATCH`, `OPENCODE_TRANSPORT_MISMATCH`, `OPENCODE_BINARY_NOT_FOUND`, `OPENCODE_HTTP_AUTH_FAILED`, `OPENCODE_PROVIDER_LIMIT`, `OPENCODE_FREE_MODEL_REFUSED`. Alexa speech is localized (ES/EN) by the core; logs keep the technical English message.
- **Out of scope for the v2 dialect:** child sessions, compaction, per-config-dir instruction files and model discovery. They are chat/UI concepts with no value for headless voice turns; their notifications are ignored safely.
- **Capabilities:** `{ streaming: true, resumeSession: true, cancel: true, readOnlyFlag: false, approvalGate: true }`.

### 4.6 `generic-cli` Driver (`src/generic-cli/`)

Declarative subprocess runner for any CLI tool.

- **Config Schema (`GenericCliConfigSchema`):**
  - `command`: `string` (required)
  - `argsTemplate`: `string[]` (required, MUST contain `"{{prompt}}"` in one of its items)
  - `resumeArgsTemplate`: `string[]` optional (used when `input.externalSessionId` is present)
  - `outputMode`: `"text" | "json"` (default `"text"`)
  - `jsonResultPath`: `string` optional (dot-separated path, e.g., `"response.text"`)
  - `jsonSessionIdPath`: `string` optional
  - `env`: `Record<string, string>` optional
- **Capabilities:** `{ streaming: false, resumeSession: Boolean(resumeArgsTemplate), cancel: true, readOnlyFlag: false, approvalGate: false }`.
- **Execution:**
  - Substitute placeholders `{{prompt}}`, `{{cwd}}`, `{{sessionId}}`, `{{securityMode}}` **per array element** (`args.map(...)`). Never join into a string or invoke `shell: true`.
  - Collect `stdout` and `stderr` (cap memory buffer at `2 MiB`).
  - On exit `0`:
    - If `outputMode === "text"`: emit `completed` with trimmed `stdout`.
    - If `outputMode === "json"`: parse `stdout` (or last non-empty JSON line), extract `jsonSessionIdPath` -> emit `session_bound` if present, extract `jsonResultPath` (or fallback stringified payload) -> emit `completed`.
  - On non-zero exit: emit `error` with `GENERIC_CLI_EXIT_${code}` and `stderr` excerpt.
- **`healthcheck`:** Check `command` resolves on `PATH` or filesystem with executable permission (plus optional `healthcheckArgs`).

---

## 5. `@any-agent-alexa/alexa-skill` Specification

### 5.1 Request Verification (`src/verifier.ts`)

Expose `AlexaRequestVerifier` interface + default `AskSdkAlexaVerifier` implementation using `SkillRequestSignatureVerifier` and `TimestampVerifier` from `ask-sdk-express-adapter`:

```ts
export interface AlexaVerifyInput {
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  envelope: Record<string, unknown>;
}

export interface AlexaVerifyResult {
  ok: boolean;
  statusCode?: 401 | 403;
  reason?: string;
  userId?: string;
  applicationId?: string;
}
```

Verification sequence (fail-closed):
1. If `!config.devBypassSignature` (or `process.env.NODE_ENV === "production"`):
   - Extract `signaturecertchainurl` and `signature` (case-insensitive header lookup). If missing -> `401`.
   - Call `SkillRequestSignatureVerifier.verify(rawBody.toString("utf8"), headers)` and `TimestampVerifier.verify(rawBody.toString("utf8"))`. Any failure -> `401`.
2. Extract `applicationId` from `envelope.context?.System?.application?.applicationId ?? envelope.session?.application?.applicationId`.
   - Must strictly equal `config.alexa.applicationId`; else -> `403`.
3. Extract `userId` from `envelope.context?.System?.user?.userId ?? envelope.session?.user?.userId`.
   - Must be present and included in `config.alexa.allowedUserIds`; else -> `403`.

### 5.2 Intent Handlers & `ask-sdk-core` Skill (`src/skill.ts`, `src/handlers/`)

Build skill via `Alexa.SkillBuilders.custom()`. All speech strings are selected from `src/i18n.ts` using `requestEnvelope.request.locale` (`es-*` -> Spanish, else English).

| Request / Intent | Slots | Gateway Call | `shouldEndSession` | Behavior |
|---|---|---|---|---|
| `LaunchRequest` | — | `gateway.startConversation(...)` | `false` | Welcome message + hint (*"Di: dile a Claude que..."*); clears stored agent sessions when `sessions.resetOnLaunch` is enabled, keeps `last_job_id` |
| `AskAgentIntent` | `query` (req, `AMAZON.SearchQuery` only) | `gateway.parseAgentPrompt(...)` → `gateway.ask(...)` | `false` | Parse a leading agent name from the transcript, send the clean prompt; if `query` empty or only an agent name, reprompt; otherwise speak answer or pending ack |
| `SwitchContextIntent` | `agent` (opt), `project` (opt) | `gateway.switchContext(...)` | `false` | If both empty, reprompt; otherwise confirm active agent/project |
| `NewConversationIntent` | — | `gateway.newConversation(...)` | `false` | Clear agent sessions and `last_job_id`, confirm in the active locale |
| `StatusIntent` | — | `gateway.getStatus(...)` | `false` | Speak current/last job progress or completed summary |
| `ResultIntent` | — | `gateway.getResult(...)` | `false` | Speak last job formatted result (works after `LaunchRequest`) |
| `CancelIntent` | — | `gateway.cancel(...)` | `false` | Cancel active job and confirm |
| `ConfirmPinIntent` | `pin` (opt) | — | `false` | Phase 1 stub: explain verbal PIN gate arrives in Phase 2 |
| `AMAZON.HelpIntent` | — | — | `false` | Concise spoken help with example phrases |
| `AMAZON.StopIntent`, `AMAZON.CancelIntent` | — | — | `true` | Brief goodbye (*"Hasta luego."*) |
| `AMAZON.FallbackIntent` | — | — | `false` | Polite re-prompt explaining carrier phrases |
| `SessionEndedRequest` | — | — | `true` | Empty 200 response |

### 5.3 `skill-package/` Templates (`packages/alexa-skill/skill-package/`)

Must include valid ASK CLI v2 manifest & interaction models for `es-ES`, `es-MX`, and `en-US`:
- `skill.json`:
  - `manifestVersion: "1.0"`, `publishingInformation.locales` for `es-ES`, `es-MX`, `en-US`
  - `apis.custom.endpoint.uri`: `"https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa"`
  - `apis.custom.endpoint.sslCertificateType`: `"Wildcard"` (standard for Cloudflare Tunnel / Tailscale Funnel / Let's Encrypt)
- Interaction models (`es-ES.json`, `es-MX.json`, `en-US.json`):
  - `invocationName`: `"mi agente"` (ES) / `"my agent"` (EN)
  - Custom slot types:
    - `AGENT_NAME` (seed values: `claude`, `opencode`, `acp`, `hermes`, `agente`)
    - `PROJECT_NAME` (seed values: `backend`, `frontend`, `api`, `proyecto`)
  - **Hard Alexa rules:** slot-level `"samples"` arrays are forbidden (they require a dialog model), and `AMAZON.SearchQuery` must be the only slot in any sample utterance.
  - Intents:
    - `AskAgentIntent` (**only** `query: AMAZON.SearchQuery`) — every sample MUST be a carrier phrase around `{query}`; the agent is parsed from the start of the transcript by the bridge. ES: `"dile a {query}"`, `"pregúntale a {query}"`, `"pregunta {query}"`, `"revisa {query}"`. EN: `"ask {query}"`, `"tell it to {query}"`, `"check {query}"`, `"what is {query}"`.
    - `SwitchContextIntent` (`agent: AGENT_NAME`, `project: PROJECT_NAME`) — e.g., `"cambia a {agent}"`, `"usa el proyecto {project}"`, `"cambia a {agent} en {project}"`.
    - `NewConversationIntent` (no slots) — e.g., `"nueva conversación"`, `"empezar de cero"`, `"olvida la tarea anterior"`; EN: `"start a new conversation"`, `"start over"`, `"forget the previous task"`.
    - `StatusIntent` — `"cómo va"`, `"cuál es el estado"`, `"ya terminó"`.
    - `ResultIntent` — `"léeme el resultado"`, `"qué respondió"`.
    - `CancelIntent` — `"cancela la tarea"`, `"detén la tarea"`.
    - `ConfirmPinIntent` (`pin: AMAZON.FOUR_DIGIT_NUMBER`) — `"confirmo con pin {pin}"`, `"pin {pin}"`.
    - Standard built-ins: `AMAZON.HelpIntent`, `AMAZON.StopIntent`, `AMAZON.CancelIntent`, `AMAZON.FallbackIntent`.

---

## 6. `@any-agent-alexa/bridge-server` Specification

### 6.1 Dual Fastify Server Factory (`src/app.ts`)

`createBridgeServers(options)` returns `{ publicApp, localApp, start(), close() }`:

1. **`publicApp` (Fastify instance bound to `config.server.host:config.server.port`):**
   - Custom JSON parser (`removeContentTypeParser('application/json')` + `addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1048576 }, ...)`) that attaches `request.rawBody = body` (via Fastify `decorateRequest('rawBody', null)`) and returns `JSON.parse(body.toString('utf8'))`.
   - `GET /healthz`: returns `200 { ok: true, version, uptimeSec }`.
   - `POST /alexa`:
     - Runs `alexaVerifier.verify({ rawBody: request.rawBody, headers: request.headers, envelope: request.body })`.
     - If `!verifyResult.ok`: logs audit warning (never logging sensitive tokens/certs) and replies `verifyResult.statusCode` (`401` or `403`) `{ error: verifyResult.reason }`.
     - Invokes `skill.invoke(request.body)` and replies `200` with the ASK `ResponseEnvelope`.
     - Explicitly does NOT register any `/api/*` routes on `publicApp`.

2. **`localApp` (Fastify instance bound to `config.localApi.host:config.localApi.port`, default `127.0.0.1:3457`):**
   - Only started when `config.localApi.enabled === true`.
   - Optional bearer auth hook: if `config.localApi.token` is configured, require `Authorization: Bearer <token>` using `crypto.timingSafeEqual` on all `/api/*` routes (`401` otherwise).
   - Routes:
     - `GET /api/status`: `{ ok: true, uptimeSec, securityDefault, agents: [...], workspaces: [...], activeJobsCount }`.
     - `GET /api/jobs`: query `?limit=20&status=...`, returns `{ jobs: JobRecord[] }`.
     - `GET /api/jobs/:id`: returns `{ job: JobRecord }` or `404`.
     - `POST /api/jobs/:id/cancel`: cancels job via `JobManager`, returns `200 { cancelled, jobId }` or `404`.
     - `GET /api/drivers/health`: runs `driver.healthcheck(agent.driverConfig)` in parallel (`Promise.allSettled`) across enabled agents, returns `{ drivers: Record<string, HealthcheckResult> }`.

---

## 7. `@any-agent-alexa/cli` Specification

Binary entrypoint: `any-agent-alexa` (`packages/cli/dist/index.js`, `#!/usr/bin/env node`). Uses `commander` for subcommand dispatch and help output.

### 7.1 `any-agent-alexa init`
Flags: `--config <path>`, `--non-interactive`, `--agent <claude-code|opencode|acp|generic-cli>`, `--locale <es-ES|es-MX|en-US>`, `--app-id <id>`, `--user-id <id>`, `--workspace <path>`, `--force`.
- Creates parent directory (`~/.any-agent-alexa/`) with mode `0700` and writes `config.json` with mode `0600`. Refuses to overwrite existing config unless `--force` is passed.
- Copies `skill-package/` templates into `~/.any-agent-alexa/skill-package/` (and prints path).
- In interactive mode (default when TTY and no `--non-interactive`), prompts for Alexa Skill `applicationId`, `userId`, default agent driver, and workspace path.
- In `--non-interactive` mode, requires `--app-id` and `--user-id` (fails with exit code `1` if missing rather than writing invalid allow-all defaults).
- Prints concise setup instructions (Alexa Developer Console import + Cloudflare Tunnel / Tailscale Funnel command targeting `http://127.0.0.1:3456`).

### 7.2 `any-agent-alexa start`
Flags: `--config <path>`, `--port <n>`, `--local-port <n>`.
- Loads and validates config (`BridgeConfigSchema`).
- Initializes `SqliteStore` (runs migrations + crash recovery).
- Validates all enabled agents' `driverConfig` via `DriverRegistry`.
- Starts `publicApp` and `localApp`.
- Handles `SIGINT` and `SIGTERM`: calls `jobManager.shutdown()` then `servers.close()` then `store.close()`, exiting cleanly (`0`).

### 7.3 `any-agent-alexa doctor`
Flags: `--config <path>`, `--json`.
Checks in order and reports pass/warn/fail per check:
1. Node.js version `>= 22.13.0` and `import("node:sqlite")` succeeds.
2. Config file exists and passes `BridgeConfigSchema`.
3. Security checks: `devBypassSignature === false`, `allowedUserIds.length > 0`, `localApi.host` is loopback, no enabled agent uses `confirm-write` (warn/fail for Phase 1).
4. SQLite DB opens, is writable, and passes `SELECT 1`.
5. Each enabled agent's `driver.healthcheck()` result. For OpenCode, additionally print the detected binary, version, selected transport and any `version`/`transport` conflict; a version below the floor is a warning, not a hard failure. Disabled OpenCode agents are not probed.
Exits `0` if all required checks pass, `1` if any check fails.

---

## 8. Required Test Suite & Fixtures

Every package MUST include Vitest tests runnable offline with `pnpm test` (no Echo hardware, no live Claude/OpenCode network calls, no AWS credentials):

| Package | Required Test Coverage |
|---|---|
| `core` | Config Zod validation (fail-closed empty allowlist, `devBypassSignature` in prod, non-loopback `localApi.host`, `sessions.ttlMs` bounds/defaults); `SqliteStore` migrations + crash recovery + session uniqueness + per-user session clearing isolation + `clearLastJob` leaving jobs intact; `AgentWorkspaceResolver` exact/alias/fuzzy STT matching + ambiguity + context fallback; `extractAgentHint` ES/EN connectors, commas, multi-word aliases, common-word negatives, clean prompt and untouched fallback; `PolicyEngine` `read-only`/`auto`/`confirm-write` fail-closed; `JobManager` sync `<5s`, async `>5s`, concurrent job rejection, `needs_approval` fail-closed cancel, `cancel()`, timeout, launch/new-conversation reset, `ResultIntent` after launch, lazy session TTL; `VoiceFormatter` markdown/code/URL/path stripping + truncation. |
| `drivers` | `claude-code` with mock Node fixture script emitting NDJSON (`session_bound`, tool `progress`, `result`, error exit, `cancel` SIGTERM); `acp` with mock Node stdio JSON-RPC fixture (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/request_permission` under `read-only` vs `auto`, `session/cancel`, `session/load` fallback, retry metadata, unknown notifications, provider quota/free-model errors); `opencode` version detection + transport matrix (1.x/2.x/unknown/missing/`opencode2`) plus an ephemeral `http.createServer` SSE test server for 1.x and a fake ACP process for 2.x (`initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/request_permission`); `generic-cli` text & JSON extraction + verification that shell metacharacters like `$(whoami); rm -rf` in `prompt` are passed literally (`shell: false`) without shell execution. |
| `alexa-skill` | `AskSdkAlexaVerifier` unit tests (missing headers `401`, wrong `applicationId` `403`, unlisted `userId` `403`, `devBypassSignature` blocked in `NODE_ENV=production`, valid verified path via mocked verifier); handler tests for every request/intent type (including `NewConversationIntent`) using ASK `RequestEnvelope` JSON fixtures in `es-ES`, `es-MX` and `en-US`; leading-agent parsing leaves only the clean prompt; `LaunchRequest` calls the session reset; `skill-package/*.json` structural validation across the three locales (no slot-level samples, `AMAZON.SearchQuery` always alone, carrier phrases, `NewConversationIntent` present). |
| `bridge-server` | Fastify `inject()` tests on `publicApp` (`GET /healthz`, `POST /alexa` rawBody preservation, `401`/`403`/`200` full round-trip with fake driver) and `localApp` (`GET /api/status`, `GET /api/jobs`, `GET /api/jobs/:id`, `POST /api/jobs/:id/cancel`, `GET /api/drivers/health`, optional bearer token check). |
| `cli` | `init --non-interactive` creating config with `0600` perms and `skill-package/`; `doctor` passing against valid temp config + fake `generic-cli` binary and failing on missing/invalid config. |

---

## 9. Architect Audit Checklist

Before marking Phase 1 complete, the coding agent and reviewing architects MUST verify every item below:

- [ ] **DAG Integrity:** `core` has zero imports/dependencies on `drivers`, `alexa-skill`, `bridge-server`, or `cli`; `alexa-skill` has zero imports on `drivers`.
- [ ] **Build & Types:** `pnpm build` and `pnpm typecheck` succeed cleanly from a fresh `pnpm clean`.
- [ ] **Offline Test Suite:** `pnpm test` passes 100% of unit and integration tests with zero skipped tests and no external network/hardware dependency.
- [ ] **No Shell Injection:** Every `child_process.spawn` call across `packages/` uses `{ shell: false }` and explicit argument arrays (zero `exec`, zero `sh -c`, zero string-interpolated commands).
- [ ] **Fail-Closed Auth & Policy:**
  - `POST /alexa` rejects missing/invalid signatures (`401`), wrong `applicationId` (`403`), and unlisted `userId` (`403`).
  - `devBypassSignature` is impossible when `NODE_ENV === "production"`.
  - `localApi` rejects non-loopback host bindings in config validation and is isolated on a separate port from `publicApp`.
  - `confirm-write` fails closed with `POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1`.
- [ ] **Wait-with-Budget & Crash Recovery:** `syncBudgetMs` returns fast answers in the same turn, continues long tasks in background without orphaned timers, enforces max 1 active job per `(userId, agentId)`, and marks interrupted `running`/`queued` jobs as `failed` (`DAEMON_RESTARTED`) on startup.
- [ ] **Interaction Model & Sessions:** all three interaction models build without slot-level samples or a mixed `AMAZON.SearchQuery`; a leading agent name is parsed into a clean driver prompt; `LaunchRequest` clears agent sessions but keeps `last_job_id`; `NewConversationIntent` clears both; expired `sessions.ttlMs` rows are ignored and replaced lazily.
- [ ] **CLI Verification:** `any-agent-alexa init --non-interactive` + `any-agent-alexa doctor` succeed end-to-end against a temporary directory.
