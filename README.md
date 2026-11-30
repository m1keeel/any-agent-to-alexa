# Any Agent to Alexa (`any-agent-to-alexa`)

Open-source, self-hosted **voice-to-agent bridge** that connects AI coding & assistant agents — **Claude Code**, **Codex**, **OpenCode**, **Hermes**, **OpenClaw**, and any **ACP / CLI / HTTP** agent — to **Amazon Alexa / Echo** devices.

> **Status:** **Phase 1 (MVP) is implemented and the main flow is verified end-to-end with a real Alexa skill** (Echo device or developer-console simulator): Alexa → Fastify webhook → signature/`applicationId`/`userId` verification → router → job manager → SQLite → agent driver → `VoiceFormatter` → spoken response.
>
> The interaction models now build in the Alexa Developer Console (issue #2) and session semantics across invocations are defined (issue #4): `LaunchRequest` starts a fresh agent conversation while keeping the last result available, and `NewConversationIntent` clears both. The `opencode` driver now detects installed OpenCode versions: 1.x uses HTTP+SSE, 2.x uses ACP (`opencode acp`), with version floors, transport conflicts and `doctor` reporting (issue #3).

---

## What It Does

Talk to your local or remote AI agents naturally through any Echo device:

> *"Alexa, dile a Claude que cuáles son las PRs abiertas de mi repositorio backend."*  
> *"Alexa, pregunta a Codex cómo van los tests."*  
> *"Alexa, dile a Hermes que resuma mis pendientes de hoy."*

### Core Capabilities

**Implemented in Phase 1**

- **No AWS Lambda required:** the Bridge Daemon itself serves the Alexa Skill HTTPS endpoint, with cryptographic signature/timestamp verification, `applicationId` validation, and a strict `userId` allowlist.
- **Wait-with-Budget execution:** fast answers are spoken in the same Alexa turn; longer jobs continue in the background and can be retrieved with `StatusIntent` / `ResultIntent`.
- **Multi-agent core:** normalized `AgentDriver` contract with `acp`, `claude-code`, `opencode`, and `generic-cli` drivers.
- **Version-aware OpenCode:** detects `opencode`/`opencode2` with `--version`, enforces floors (1.x >= 1.18.31, 2.x >= 2.0.14), keeps HTTP+SSE for 1.x, and delegates 2.x to the ACP driver (`opencode acp`). `doctor` reports binary, version, transport and conflicts.
- **Routing by voice:** configurable agent/workspace aliases with exact, compact, and fuzzy matching for speech-to-text noise.
- **Persistent jobs and sessions:** SQLite (`node:sqlite`) stores jobs, agent sessions, active context, and audit logs across short-lived Alexa turns.
- **Voice-first output:** deterministic Level-0 `VoiceFormatter` strips markdown, code, URLs, and long paths and clamps answers to short spoken summaries.
- **Fail-closed security:** `confirm-write` and driver permission requests are blocked in Phase 1; `read-only` and `auto` are the only executable modes.
- **CLI:** `init`, `start`, and `doctor`, plus a dual-listener Fastify server (public Alexa webhook + loopback admin API).

**Planned for later phases**

- `codex` and `hermes` / generic HTTP drivers.
- Verbal PIN / out-of-band approval for `confirm-write`.
- Live tool-progress narration and LLM-backed voice summaries.
- Outbound notifications (Telegram / ntfy) and reverse `alexa-mcp`.
- Optional Relay + OAuth 2.0 universal Alexa Skill.

### Voice Phrases and Session Behavior

`AskAgentIntent` has a **single `AMAZON.SearchQuery` slot**. The bridge parses a configured agent name at the start of the transcript; the name is optional and is never sent to the driver:

| You say | Agent used | Prompt sent to the agent |
|---|---|---|
| *"dile a Claude que revise los tests"* / *"ask Claude to check the tests"* | Claude (parsed from the query) | `revise los tests` / `check the tests` |
| *"pregunta qué hora es"* / *"check the time"* | Active context, workspace default, config default, or the only enabled agent | Full transcript |

- Supported ES carriers: `dile a …`, `pregúntale a …`, `pregunta …`, `revisa …`.
- Supported EN carriers: `ask …`, `tell it to …`, `check …`, `what is …`.
- The parser tolerates leading connectors/noise (`a`, `al`, `con`, `para`, `que`, `to`, `for`, `the`), commas and quotes. It never treats common words (`about`, `que`, `the`, `esto`, `eso`) as agents, and an explicitly named but unknown/disabled agent **fails closed** instead of silently using another one.
- *"cambia a Claude"* / *"switch to Claude"* changes the active agent without asking it anything.
- *"nueva conversación"* / *"start a new conversation"* clears the stored agent session **and** the last-job pointer, then keeps the Alexa session open for a fresh ask.

**What survives closing the skill:** jobs and their full/spoken results are never deleted, so `StatusIntent` and `ResultIntent` keep working. The active agent/workspace context also survives. Agent sessions survive by default across short Alexa turns because `sessions.resetOnLaunch` defaults to `false`; set it to `true` to clear them on `LaunchRequest` (never while a job is running or waiting for a PIN). `user_context.last_job_id` is preserved so *"léeme el resultado"* still returns the previous answer after re-opening the skill. An optional `sessions.ttlMs` lazily expires idle agent sessions.

---

## Architecture Overview

```text
┌───────────────────────────┐        HTTPS (Signed ASK)        ┌─────────────────────────────────────┐
│   Amazon Echo / Alexa     │ ───────────────────────────────▶ │        Bridge Daemon (Node/TS)      │
│   Custom Skill (no Lambda)│ ◀─────────────────────────────── │  • ASK signature & userId verifier  │
└───────────────────────────┘     Wait-with-Budget (~5 s)      │  • Router (agent × workspace alias) │
                                                               │  • Policy (read-only / auto)        │
┌───────────────────────────┐     Outbound Notifications       │  • Async Job Queue (SQLite)         │
│ Telegram / ntfy (Phase 3) │ ◀─────────────────────────────── │  • VoiceFormatter (TTS summarizer)  │
└───────────────────────────┘                                  └──────────────────┬──────────────────┘
                                                                                  │
                 ┌────────────────────────┬───────────────────────┬───────────────┴──────────┐
                 ▼                        ▼                       ▼                          ▼
        ┌─────────────────┐      ┌─────────────────┐     ┌─────────────────┐       ┌──────────────────┐
        │   ACP Driver    │      │ Claude Code     │     │ OpenCode        │       │ Generic CLI      │
        │  (stdio JSON)   │      │ (stream-json)   │     │ (ACP / v1 HTTP) │       │ (declarative)    │
        └─────────────────┘      └─────────────────┘     └─────────────────┘       └──────────────────┘
```

### Request lifecycle

1. Alexa sends a signed JSON request to `POST /alexa` over HTTPS (Cloudflare Tunnel, Tailscale Funnel, or a VPS reverse proxy).
2. Fastify keeps the raw request body for ASK signature verification, then validates `applicationId` and the `userId` allowlist.
3. `ask-sdk-core` routes the intent to a handler. Handlers only translate Alexa ↔ `BridgeGateway`; they contain no agent logic.
4. `JobManager.ask()` resolves the agent/workspace, enforces policy, persists a job, and starts the driver.
5. Driver events (`session_bound`, `progress`, `completed`, `error`, `needs_approval`) update SQLite.
6. If the job finishes within `syncBudgetMs`, Alexa speaks the answer in the same turn. Otherwise it speaks a pending acknowledgement and the job continues in the background.
7. `StatusIntent` and `ResultIntent` read the last job from SQLite, so the answer remains available even after the Alexa session has closed.

### Two kinds of “session”

| Layer | Scope | Persistence |
|---|---|---|
| Alexa session | One short conversation with the Echo | Managed by Alexa; the bridge does not store it |
| Bridge context | `activeAgentId`, `activeWorkspaceId`, `lastJobId` | SQLite `user_context`, per `userId` |
| Agent session | The agent's own session (`session_id`, ACP `sessionId`, OpenCode session) | SQLite `sessions`, per `(userId, agentId, workspaceId)` |
| Job | Prompt, status, full result, spoken result | SQLite `jobs` |

`LaunchRequest` keeps the conversation going by default; with `sessions.resetOnLaunch: true` it deletes the user's `sessions` rows but **keeps `last_job_id`**, so unrelated asks get a fresh agent session while *"read me the result"* still works after re-opening. Sessions are never cleared while the user has a queued/running/`needs_approval` job. If the latest job is still active, `LaunchRequest` speaks its live status or PIN challenge instead of the generic welcome. `NewConversationIntent` explicitly clears both the agent session and `last_job_id`. Jobs and stored results are never deleted. If `sessions.ttlMs > 0`, a stored agent session older than that is ignored and deleted at ask time (lazy check, no timers).

### Wait-with-Budget

- Default `syncBudgetMs`: **5000 ms** (configurable `1000–6500`).
- If the agent finishes inside the budget, the answer is spoken immediately.
- If not, Alexa hears a pending acknowledgement; the job keeps running and the result is available via `StatusIntent` / `ResultIntent`.
- The hard Alexa response limit is ~8 s, so 6500 ms is the practical maximum for the sync window.
- A real OpenCode job that took **5.5 s** produced the pending acknowledgement and completed 0.5 s later; “read me the result” then spoke the stored answer correctly.

---

## Repository Structure

```text
any-agent-to-alexa/
├── packages/
│   ├── core/                 # contracts, config, SQLite, router, policy, JobManager, VoiceFormatter
│   │   └── src/
│   │       ├── contracts/    # AgentDriver, BridgeGateway, JobRecord, NormalizedEvent
│   │       ├── config/       # Zod schema, config loader, fail-closed validation
│   │       ├── storage/      # node:sqlite store, migrations, crash recovery
│   │       ├── router/       # agent/workspace resolution + fuzzy matching
│   │       ├── policy/       # read-only / confirm-write / auto
│   │       ├── jobs/         # orchestration, wait-with-budget, cancel, shutdown
│   │       └── voice/        # prompt hint + TTS cleanup
│   ├── drivers/              # acp, claude-code, opencode, generic-cli + registry
│   ├── alexa-skill/          # verifier, ASK handlers, i18n, skill-package/
│   ├── bridge-server/        # Fastify public webhook + loopback admin API
│   └── cli/                  # any-agent-alexa init / start / doctor
├── docs/
│   ├── SPEC-phase1.md        # Phase 1 specification
│   └── reviews/              # architecture/code review reports
├── tests/fixtures/alexa/     # real Alexa RequestEnvelope fixtures
├── AGENTS.md                 # architecture rules and locked decisions
├── alexa-agentes-guia.md     # initial research notes
└── README.md
```

Dependency DAG (strict):

```text
cli ──▶ bridge-server ──▶ alexa-skill ──▶ core
                     ├──▶ drivers     ──▶ core
```

`core` depends only on `zod` and Node built-ins. `drivers` depends only on `core`. `alexa-skill` depends only on `core` + `ask-sdk-*`.

## Tech Stack

- **Runtime:** Node.js 22.13+ / TypeScript strict ESM (`NodeNext`, project references).
- **Monorepo:** pnpm workspaces + `tsc -b` + Vitest.
- **HTTP server:** Fastify 5 with Pino structured logging and two isolated listeners.
- **Alexa:** `ask-sdk-core` + `ask-sdk-express-adapter` signature/timestamp verifier; ASK CLI v2 `skill-package/`.
- **Validation:** Zod for the bridge config and every driver config.
- **Persistence:** built-in `node:sqlite` (`DatabaseSync`, WAL, prepared statements).
- **Drivers:** ACP over stdio JSON-RPC, Claude Code `stream-json`, OpenCode 1.x HTTP+SSE / 2.x ACP with version detection, declarative `generic-cli`.
- **Deployment:** local CLI + Tailscale Funnel / Cloudflare Tunnel / VPS reverse proxy. Docker is planned, not implemented in Phase 1.

---

## Quick Start (Phase 1)

### Prerequisites

- Node.js **>= 22.13** (verified with Node 24)
- pnpm **>= 9** (verified with pnpm 12.6)
- An Amazon developer account and an Echo device (development mode)
- A public HTTPS endpoint: **Tailscale Funnel**, **Cloudflare Tunnel**, or a VPS reverse proxy

### Build and test

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

Current suite: **22 test files, 356 tests**, all offline (no Echo, no live agent calls).

### Create a config

```bash
node packages/cli/dist/index.js init \
  --non-interactive \
  --config ~/.any-agent-alexa/config.json \
  --app-id amzn1.ask.skill.XXXXXXXX \
  --user-id amzn1.ask.account.XXXXXXXX \
  --agent generic-cli \
  --locale en-US
```

Then run the diagnostics:

```bash
node packages/cli/dist/index.js doctor --config ~/.any-agent-alexa/config.json
```

`doctor` checks Node/`node:sqlite`, config validity, signature bypass, allowlist, loopback admin API, `confirm-write` usage, SQLite writability, and driver healthchecks.

### Start the bridge

```bash
node packages/cli/dist/index.js start --config ~/.any-agent-alexa/config.json
```

The bridge opens two listeners:

- `127.0.0.1:3456` — public webhook (`POST /alexa`, `GET /healthz`)
- `127.0.0.1:3457` — loopback admin API (`/api/*`, optional bearer token)

Expose **only** the webhook:

```bash
tailscale funnel 3456
# or
cloudflared tunnel --url http://127.0.0.1:3456
```

The Alexa endpoint is:

```text
https://<your-tailnet-host>/alexa
```

Keep `/api/*` private; it can read prompts/results and cancel jobs.

### Configure the Alexa skill

1. Create a **Custom** skill in the Alexa Developer Console with **English (US)** (or `es-ES` / `es-MX` / `es-US`).
2. Choose **Provision your own** hosting.
3. Paste the interaction model for your locale (`packages/alexa-skill/skill-package/interactionModels/custom/<locale>.json`) and build it. The models are directly buildable: no slot-level `samples`, `AskAgentIntent` uses a single `AMAZON.SearchQuery` slot, and `SwitchContextIntent` uses a free-form `target` SearchQuery so custom agent/workspace aliases work without editing closed slot types. The agent is parsed from the start of the transcript or the `target` phrase.
4. Set **Endpoint → HTTPS** to `https://<your-tailnet-host>/alexa` and choose a trusted-CA certificate.
5. Enable **Development** testing for your account.
6. Invoke the skill: *“Alexa, open my agent.”*
7. The first request will return `403` until your real `userId` is in `allowedUserIds`. Capture it from the request/logs, add it to the config, and restart the bridge. This is intentional fail-closed behavior.
8. Test:
   - *“dile a Claude que revise los tests”* / *“ask Claude to check the tests”* (agent parsed from the query)
   - *“pregunta qué hora es”* / *“check the time”* (agent from active/default context)
   - *“cómo va”* / *“how is it going”*
   - *“léeme el resultado”* / *“read me the result”*
   - *“nueva conversación”* / *“start a new conversation”*
   - *“cancela la tarea”* / *“cancel the task”*

---

## Verified End-to-End

| Check | Evidence |
|---|---|
| Build / typecheck / tests | `pnpm build`, `pnpm typecheck`, `pnpm test` → 22 files, 356 tests passing |
| Local synthetic Alexa request | `POST /alexa` → `200`, job `completed`, `StatusIntent` / `ResultIntent` read the stored answer |
| Real Alexa skill (Echo device or simulator) | LaunchRequest, AskAgentIntent, signature/`applicationId`/`userId` checks, HTTPS through Tailscale Funnel |
| Fail-closed allowlist | First real request returned `403 userId is not allowed`; after adding the real `userId`, the same launch succeeded |
| Wait-with-Budget | A 5.5 s OpenCode job returned the pending acknowledgement at 5.0 s and completed at 5.5 s; “read me the result” spoke the stored answer |
| OpenCode 2.x via ACP | `opencode acp` produced `session_bound` + `completed` for a real prompt; the bridge used the ACP driver, not the v1 HTTP driver |
| Local admin API | `GET /api/status` returned `401` without the bearer token and `200` with it |

### OpenCode 1.x and 2.x

The native `opencode` driver now supports both generations from one agent entry:

- It runs `<opencodeBinary> --version` (no shell, short timeout) and enforces **OpenCode 1.x >= `1.18.31`** or **2.x >= `2.0.14`**.
- **1.x** keeps the HTTP + SSE flow (`/session`, `/event`, `/prompt_async`, `/global/health`).
- **2.x** is delegated to the existing ACP driver as `<binary> acp`, with `OPENCODE_CLIENT=acp` and `OPENCODE_ENABLE_QUESTION_TOOL=false`.
- `version: "auto"` follows the detected major; explicit `version`/`transport` conflicts fail closed (`OPENCODE_VERSION_MISMATCH` / `OPENCODE_TRANSPORT_MISMATCH`).
- `opencode2` is supported as an `opencodeBinary` alias, without duplicating the driver.
- Detection runs on the bridge host, so the selected `opencodeBinary` must be installed locally (even when `baseUrl` points at a remote OpenCode 1.x server). For a remote-only setup, point `opencodeBinary` at a local binary matching the server version or use the dedicated `acp` agent config instead.

Example for OpenCode 1.x (HTTP):

```json
{
  "agents": {
    "opencode": {
      "driver": "opencode",
      "displayName": "OpenCode",
      "aliases": ["opencode", "open code"],
      "enabled": true,
      "securityMode": "read-only",
      "driverConfig": {
        "opencodeBinary": "opencode",
        "version": "auto",
        "transport": "auto",
        "baseUrl": "http://127.0.0.1:4096"
      }
    }
  }
}
```

Example for OpenCode 2.x (ACP, installed through the `opencode2` alias):

```json
{
  "driverConfig": {
    "opencodeBinary": "opencode2",
    "version": "auto",
    "transport": "auto",
    "env": {},
    "acpInitTimeoutMs": 20000
  }
}
```

`doctor` prints the resolved decision, for example:

```text
[PASS] driver:opencode: binary=opencode2, version=2.0.14, transport=acp; OpenCode 2.0.14 selected ACP (auto for OpenCode 2.x); ACP initialize handshake succeeded
```

**Model selection:** ACP does not accept model/agent flags from the bridge. OpenCode reads them from the project or global `opencode.json`. Use a paid model to avoid the free-model privacy refusal:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/deepseek-v4.1-flash",
  "instructions": ["AGENTS.md"]
}
```

If the free model is used, OpenCode returns *“Free models may train on request data”*. The bridge maps this to `OPENCODE_FREE_MODEL_REFUSED`, speaks a localized explanation, and the technical message tells you to configure a paid model in `opencode.json`. Other provider rate limits, quotas and budgets map to `OPENCODE_PROVIDER_LIMIT` and ask you to retry later and check your plan/credits.

The v2 ACP dialect is intentionally minimal for voice: it handles the `session/load` other-folder refusal, retry metadata, provider quota/rate-limit errors and unknown notifications. Child sessions, compaction, per-config-dir instructions and model discovery are out of scope: they are chat/UI features without value for headless voice turns. Their notifications are ignored safely.

---

## Security Model

- **Fail-closed Alexa auth:** signature + timestamp, exact `applicationId`, and `userId` allowlist. `devBypassSignature` is rejected when `NODE_ENV=production`.
- **Dual listeners:** the public listener exposes only `/alexa` and `/healthz`; `/api/*` lives on a separate loopback-only listener.
- **Local admin API:** optional bearer token using `timingSafeEqual`; without a token, any local process can read job prompts/results.
- **No shell injection:** every subprocess driver uses `spawn(command, args, { shell: false })` with explicit argument arrays. Voice transcripts are never interpolated into a shell string.
- **Phase 1 policy:** `read-only` and `auto` execute; `confirm-write` is blocked with `POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1`. Driver `needs_approval` events fail closed and cancel the job.
- **Read-only caveat:** enforcement is per driver. `claude-code` uses `--permission-mode plan`; `acp` allows read/search/think and rejects writes with `needs_approval`; `opencode` 1.x rejects permission requests and 2.x uses the ACP permission path; `generic-cli` does not enforce read-only by itself and must be configured with an appropriate command/template.
- **Never expose agent ports or `/api/*`:** only the public webhook sits behind the tunnel.

---

## Testing

```bash
pnpm test            # full offline suite
pnpm test:watch      # watch mode
```

- `core`: config fail-closed cases, SQLite migrations/crash recovery/session isolation, router matching/ambiguity, leading-agent parsing (ES/EN, connectors, common-word negatives), policy, JobManager sync/async/timeout/cancel, launch/new-conversation reset, lazy session TTL, VoiceFormatter.
- `drivers`: mock Claude NDJSON, ACP JSON-RPC over stdio (including `session/load` fallback, retry metadata, unknown notifications and provider quota/free-model errors), OpenCode 1.x SSE test server + 2.x fake ACP process + version/transport matrix, generic-cli shell-injection checks.
- `alexa-skill`: verifier (401/403, `Signature-256`), every request/intent fixture (Launch, 11 intents, SessionEnded) in ES-MX/ES-ES/EN-US, agent-parsing handler behavior, skill-package structural checks (no slot samples, SearchQuery alone, NewConversationIntent).
- `bridge-server`: Fastify `inject()` tests for `/healthz`, `/alexa`, `/api/*`, bearer auth, listener lifecycle.
- `cli`: `init` permissions/config, `doctor` read-only behavior, `start` wiring, `main`/commander parsing.

Caveat: `packages/*/tsconfig.json` only includes `src/**/*.ts`, so `pnpm typecheck` does **not** typecheck the test files; Vitest transpiles them without typechecking.

---

## Known Issues / Limitations

- **#2 — fixed.** All three interaction models now build without slot-level samples and keep `AMAZON.SearchQuery` alone; the structural test enforces it.
- **#3 — fixed.** The native `opencode` driver detects 1.x/2.x, keeps HTTP+SSE for 1.x, delegates 2.x to ACP, and `doctor` reports binary/version/transport conflicts. The v2 dialect is limited to `session/load` fallback, retries and quota/rate-limit errors; child sessions, compaction, config-dir instructions and model discovery are intentionally out of scope.
- **#4 — fixed.** `LaunchRequest` resets agent sessions while keeping the last result available, `NewConversationIntent` clears session and last-job state, and `sessions.ttlMs` provides lazy expiry.
- Phase 1 intentionally does **not** implement: codex/hermes drivers, verbal PIN, Level-1 LLM summaries, progressive responses, outbound notifications, `alexa-mcp`, Relay/OAuth, Docker, or `pair`.
- `skill.json` still contains the `https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa` placeholder; `init` copies it but does not replace the endpoint.
- No CI, ESLint, or Prettier configuration yet.
- `docs/` is currently ignored for new files in `.gitignore`; the existing `docs/SPEC-phase1.md` and `docs/reviews/*` files remain tracked. Remove the ignore rule when the docs are ready to be versioned again.

---

## Roadmap

### Phase 1 — MVP Core ✅ (implemented, with the issues above)
- Monorepo, strict DAG, build/test tooling.
- Alexa HTTPS endpoint with signature/`applicationId`/`userId` verification.
- Wait-with-Budget + `StatusIntent` / `ResultIntent` / `CancelIntent`.
- Router with aliases and active context.
- `acp`, `claude-code`, `opencode` (1.x HTTP / 2.x ACP auto-detected), `generic-cli` drivers.
- Deterministic `VoiceFormatter`.
- `skill-package/` templates, `init`, `start`, `doctor`.

### Phase 2 — Full Multi-Agent & Verbal Security
- Native `codex` (`codex exec --json`) and `hermes` / `http-agent` drivers.
- `confirm-write` with verbal PIN / out-of-band approval.
- Live tool-progress narration.
- Optional LLM-backed `VoiceFormatter`.

### Phase 3 — Outbound Notifications & Bidirectional Mode
- Telegram / ntfy notifications for background completions and approval requests.
- Reverse `Agent → Alexa` via `alexa-mcp`.

### Phase 4 — Optional Universal Alexa Skill
- WebSocket Relay + OAuth 2.0 Account Linking for a single public skill.

---

## References

- [AGENTS.md](./AGENTS.md) — architecture rules and locked decisions.
- [docs/SPEC-phase1.md](./docs/SPEC-phase1.md) — Phase 1 specification.
- [docs/reviews/](./docs/reviews/) — code review reports.
- [alexa-agentes-guia.md](./alexa-agentes-guia.md) — initial research notes and Alexa limits.
- [`stablyai/orca`](https://github.com/stablyai/orca) — multi-agent orchestration and ACP/OpenCode reference.
- Fixed issues: [#2](https://github.com/Migueaali12/any-agent-to-alexa/issues/2) (interaction model), [#3](https://github.com/Migueaali12/any-agent-to-alexa/issues/3) (OpenCode 1.x/2.x), [#4](https://github.com/Migueaali12/any-agent-to-alexa/issues/4) (session semantics).
