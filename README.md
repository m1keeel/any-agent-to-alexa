# Any Agent to Alexa (`any-agent-to-alexa`)

Open-source, self-hosted **voice-to-agent bridge** that connects AI coding & assistant agents — **Claude Code**, **Codex**, **OpenCode**, **Hermes**, **OpenClaw**, and any **ACP / CLI / HTTP** agent — to **Amazon Alexa / Echo** devices.

> **Status:** **Phase 1 (MVP), Phase 2, and the post-Phase-2 gaps are implemented and verified end-to-end with a real Alexa skill** (Echo device or developer-console simulator): Alexa → Fastify webhook → signature/`applicationId`/`userId` verification → router → job manager → SQLite → agent driver → `VoiceFormatter` → spoken response. The **AATA CLI refactor** is implemented and covered by the offline suite; the manual first-run Echo checklist in [docs/SPEC-aata-cli.md](./docs/SPEC-aata-cli.md) remains the final acceptance step.
>
> The public CLI is now **`aata-agents`** with the **`aata`** executable. `aata setup` is an English-only, reviewed, re-runnable wizard that writes local config plus an AATA-managed ASK CLI v2 `skill-package/`, prints the manual Alexa Developer Console steps, and resumes with `aata setup --resume` for fail-closed Alexa user pairing. AATA never creates, updates, builds, certifies or publishes a skill in your Amazon account.

---

## What It Does

Talk to your local or remote AI agents naturally through any Echo device:

> *"Alexa, dile a Claude que cuáles son las PRs abiertas de mi repositorio backend."*  
> *"Alexa, pregunta a Codex cómo van los tests."*  
> *"Alexa, dile a Hermes que resuma mis pendientes de hoy."*

### Core Capabilities

**Implemented (Phase 1 + Phase 2 + gaps + AATA CLI)**

- **No AWS Lambda required:** the Bridge Daemon itself serves the Alexa Skill HTTPS endpoint, with cryptographic signature/timestamp verification, `applicationId` validation, and a strict `userId` allowlist.
- **Wait-with-Budget execution:** fast answers are spoken in the same Alexa turn; longer jobs continue in the background and can be retrieved with `StatusIntent` / `ResultIntent`.
- **Multi-agent core:** normalized `AgentDriver` contract with `acp`, `claude-code`, `opencode`, `codex`, `hermes`, `http-agent`, and `generic-cli` drivers.
- **Version-aware OpenCode:** detects `opencode`/`opencode2` with `--version`, enforces floors (1.x >= 1.18.31, 2.x >= 2.0.14), keeps HTTP+SSE for 1.x, and delegates 2.x to the ACP driver (`opencode acp`). `doctor` reports binary, version, transport and conflicts.
- **Routing by voice:** configurable agent/workspace aliases with exact, compact, and fuzzy matching for speech-to-text noise. `SwitchContextIntent` uses a single `AMAZON.SearchQuery` target and accepts compound “agent en/in/on workspace” phrasing.
- **Persistent jobs and sessions:** SQLite (`node:sqlite`) stores jobs, agent sessions, active context, and audit logs across short-lived Alexa turns.
- **Verbal security:** `confirm-write` uses a strict 4-digit verbal PIN with scrypt hashing, approval TTL, per-user lockout, pre-flight and mid-run approval gates, plus a loopback `/api/approvals` admin API.
- **Live narration:** localized tool-progress narration in `StatusIntent` / `ResultIntent` and best-effort Alexa Progressive Responses while a job is running.
- **Voice-first output:** deterministic Level-0 `VoiceFormatter` strips markdown, code, URLs, and long paths; an optional Level-1 LLM summarizer has a strict timeout and falls back deterministically to Level 0.
- **Locales:** `es-ES`, `es-MX`, `es-US`, and `en-US`, including `speechLanguage`, voice catalogs, interaction models, and Alexa fixtures.
- **CLI:** `aata setup` / `aata setup --resume`, `aata start`, `aata doctor`, plus typed `agents`, `workspaces`, `locales`, `security`, `invocation`, and `config` commands. The daemon and tunnels remain manual; configuration changes print the restart reminder.

**Planned for later phases**

- Outbound notifications (Telegram / ntfy) and reverse `Agent → Alexa` via `alexa-mcp`.
- Optional Relay + OAuth 2.0 universal Alexa Skill.
- Docker packaging.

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
┌───────────────────────────┐        HTTPS (Signed ASK)        ┌─────────────────────────────────────────┐
│   Amazon Echo / Alexa     │ ───────────────────────────────▶ │        Bridge Daemon (Node/TS)          │
│   Custom Skill (no Lambda)│ ◀─────────────────────────────── │  • ASK signature & userId verifier      │
└───────────────────────────┘     Wait-with-Budget (~5 s)      │  • Router (agent × workspace alias)     │
                                                               │  • Policy (read-only/confirm-write/auto)│
┌───────────────────────────┐     Outbound Notifications       │  • Async Job Queue (SQLite)             │
│ Telegram / ntfy (Phase 3) │ ◀─────────────────────────────── │  • VoiceFormatter (TTS summarizer)      │
└───────────────────────────┘                                  └──────────────────┬──────────────────────┘
                                                                                  │
                 ┌────────────────────────┬───────────────────────┬───────────────┴──────────┐
                 ▼                        ▼                       ▼                          ▼
        ┌─────────────────┐      ┌─────────────────┐     ┌─────────────────┐       ┌──────────────────┐
        │   ACP Driver    │      │ Claude / Codex  │     │ OpenCode        │       │ Generic / HTTP   │
        │  (stdio JSON)   │      │ (stream / JSONL)│     │ (ACP / v1 HTTP) │       │ (declarative)    │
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
│   │       ├── policy/       # PIN hashing, lockout, read-only / confirm-write / auto
│   │       ├── jobs/         # orchestration, approvals, wait-with-budget, cancel, shutdown
│   │       └── voice/        # prompt hint, TTS cleanup, progress narration, Level-1 summarizer
│   ├── drivers/              # acp, claude-code, opencode, codex, hermes, http-agent, generic-cli
│   ├── alexa-skill/          # verifier, ASK handlers, progressive responses, i18n, skill-package/
│   ├── bridge-server/        # Fastify public webhook + loopback admin/approvals API
│   └── cli/                  # aata setup/start/doctor + typed config commands
├── docs/
│   ├── SPEC-phase1.md        # Phase 1 specification (historical)
│   ├── SPEC-phase2.md        # Phase 2 specification (historical)
│   ├── SPEC-phase2-gaps.md   # real-device gaps (#10–#15)
│   ├── SPEC-issues-17-18.md  # ACP replay isolation + read-only workspace UX
│   ├── SPEC-aata-cli.md      # AATA CLI, setup, safe config and skill projection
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
- **Drivers:** ACP over stdio JSON-RPC, Claude Code `stream-json`, Codex `exec --json`, Hermes ACP/HTTP, OpenCode 1.x HTTP+SSE / 2.x ACP with version detection, universal `http-agent` (webhook, `/v1/runs`, OpenAI-compatible), and declarative `generic-cli`.
- **Deployment:** local CLI + Tailscale Funnel / Cloudflare Tunnel / VPS reverse proxy. Docker is planned.

---

## Quick Start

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

The full suite is offline: no Echo device, live agent calls, or paid APIs are required.

### Create a config

The recommended path is the reviewed, English-only guided setup:

```bash
npx aata-agents setup
```

AATA writes local configuration and generates an AATA-managed `skill-package/`, then prints the exact manual Alexa Developer Console steps. It does **not** change your Amazon account.

After completing the console steps and exposing the webhook, finish pairing:

```bash
npx aata-agents setup --resume
```

For automation, you can supply known Alexa IDs and an explicit scope:

```bash
npx aata-agents setup \
  --config ~/.any-agent-alexa/config.json \
  --agent generic-cli \
  --locale en-US \
  --application-id amzn1.ask.skill.XXXXXXXX \
  --user-id amzn1.ask.account.XXXXXXXX \
  --yes --json
```

Then run the diagnostics:

```bash
npx aata-agents doctor --config ~/.any-agent-alexa/config.json
```

`doctor` checks Node/`node:sqlite`, config validity, signature bypass, allowlist, loopback admin API, `confirm-write` usage, SQLite writability, and driver healthchecks.

### Start the bridge

```bash
npx aata-agents start --config ~/.any-agent-alexa/config.json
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

1. Run `aata setup` first; it prints the exact console URL and per-locale paths.
2. Create a **Custom** skill in the Alexa Developer Console with **Provision your own** hosting.
3. For each enabled locale, open **CUSTOM → Interaction Model → JSON Editor** and paste the generated model from `~/.any-agent-alexa/skill-package/interactionModels/custom/<locale>.json`, then **Save Model** and **Build Model**. The models are directly buildable: no slot-level `samples`, `AskAgentIntent` uses a single `AMAZON.SearchQuery` slot, and `SwitchContextIntent` uses a free-form `target` SearchQuery so custom agent/workspace aliases work without editing closed slot types.
4. Set **Endpoint → HTTPS** to the endpoint printed by setup (an HTTPS URL ending in `/alexa`) and choose a certificate option matching your trusted/wildcard tunnel certificate.
5. Enable **Development** testing for your account.
6. Run `aata setup --resume` and make a request from the simulator or an Echo; AATA shows the verified `userId` and asks for local confirmation before adding it to `allowedUserIds`.
7. Start `aata start` and expose only port `3456` (not the admin API on `3457`).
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
| Build / typecheck / tests | `pnpm build`, `pnpm typecheck`, `pnpm test` → all passing (offline suite) |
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
- **Execution policy:** `read-only` and `auto` execute; `confirm-write` requires a strict 4-digit verbal PIN, with a pre-flight gate and mid-run approval where the driver supports it. PINs are stored only as salted `scrypt` hashes; approvals have a TTL, wrong attempts trigger a per-user lockout, and pending approvals can also be resolved through the loopback admin API.
- **Read-only caveat:** enforcement is per driver. `claude-code` uses `--permission-mode plan`; `acp` allows read/search/think and fails closed on write/execute tool calls; `opencode` 1.x rejects permission requests and 2.x inherits the ACP guard; `generic-cli` does not enforce read-only by itself and must be configured with an appropriate command/template.
- **Never expose agent ports or `/api/*`:** only the public webhook sits behind the tunnel.

---

## Testing

```bash
pnpm test            # full offline suite
pnpm test:watch      # watch mode
```

- `core`: config fail-closed cases, SQLite migrations/crash recovery/session isolation, router matching/ambiguity, leading-agent parsing (ES/EN, connectors, common-word negatives), policy, JobManager sync/async/timeout/cancel, launch/new-conversation reset, lazy session TTL, VoiceFormatter.
- `drivers`: mock Claude NDJSON, ACP JSON-RPC over stdio (including `session/load` fallback, retry metadata, OpenCode 2.4.x tool-progress deduplication, the fail-closed `read-only` guard, unknown notifications and provider quota/free-model errors), `codex` JSONL, `hermes` version/env/ACP, `http-agent` webhook/runs/OpenAI-compatible modes, OpenCode 1.x SSE test server + 2.x fake ACP process + version/transport matrix, generic-cli shell-injection checks.
- `alexa-skill`: verifier (401/403, `Signature-256`), every request/intent fixture (Launch, 11 intents, SessionEnded) in ES-MX/ES-ES/ES-US/EN-US, agent-parsing handler behavior, Progressive Response timer/directive behavior, ConfirmPinIntent, skill-package structural checks (no slot samples, SearchQuery alone, NewConversationIntent, es-US).
- `bridge-server`: Fastify `inject()` tests for `/healthz`, `/alexa`, `/api/*`, `/api/approvals`, bearer auth, listener lifecycle.
- `cli`: AATA command tree/bins, guided setup and resume, typed agent/workspace/locale/security/invocation/config commands, redaction, plans/backups/conflicts, setup-state persistence, and English next steps.

Caveat: `packages/*/tsconfig.json` only includes `src/**/*.ts`, so `pnpm typecheck` does **not** typecheck the test files; Vitest transpiles them without typechecking.

### Publishing

The public CLI package is `aata-agents`; internal `@any-agent-alexa/*` runtime packages are published publicly in dependency order with pnpm. Before release:

```bash
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm --recursive pack --pack-destination ./artifacts/packs
```

Inspect the tarballs for `workspace:*`, both `aata` bins, and the bundled `alexa-skill/skill-package` templates. Publishing is always an explicit maintainer action.

---

## Known Issues / Limitations

- **#2 — fixed.** All four interaction models now build without slot-level samples and keep `AMAZON.SearchQuery` alone; the structural test enforces it.
- **#3 — fixed.** The native `opencode` driver detects 1.x/2.x, keeps HTTP+SSE for 1.x, delegates 2.x to ACP, and `doctor` reports binary/version/transport conflicts. The v2 dialect is limited to `session/load` fallback, retries and quota/rate-limit errors; child sessions, compaction, config-dir instructions and model discovery are intentionally out of scope.
- **#4 — fixed.** `LaunchRequest` is contextual and `sessions.resetOnLaunch` defaults to `false`; active jobs keep their sessions, while `NewConversationIntent` and lazy `sessions.ttlMs` still provide explicit cleanup.
- **#10–#15 — implemented in PR #16.** First-class `es-US`, single `target` slot for `SwitchContextIntent`, OpenCode 2.4.x ACP progress extraction, contextual launch/session UX, the fail-closed `read-only` ACP guard with `doctor` warning, and strict 4-digit PINs across core, CLI and Alexa models.
- **#17–#18 — implemented in PR #19.** ACP `session/load` replay is ignored before the new prompt, and `READ_ONLY_WRITE_DENIED` speech names the workspace and suggests an existing writable alternative without leaking paths.
- Phase 3/4 intentionally do **not** implement outbound notifications, `alexa-mcp`, Relay/OAuth, Docker, or `pair` yet.
- `skill.json` keeps the `https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa` placeholder only until setup receives an endpoint; the generated package is updated when `--endpoint-url` or the setup Endpoint section supplies one.
- Configuration commands do not hot-reload a running daemon: restart `aata start` after changes.
- Pairing requires the manual Alexa Developer Console steps; AATA never automates Amazon changes.
- CI exists (`.github/workflows/ci.yml`); ESLint/Prettier are not configured yet.
- `docs/SPEC-*.md` and `docs/reviews/**` are tracked; other local docs remain ignored by `.gitignore`.

---

## Roadmap

### Phase 1 — MVP Core ✅ (implemented)
- Monorepo, strict DAG, build/test tooling.
- Alexa HTTPS endpoint with signature/`applicationId`/`userId` verification.
- Wait-with-Budget + `StatusIntent` / `ResultIntent` / `CancelIntent`.
- Router with aliases and active context.
- `acp`, `claude-code`, `opencode` (1.x HTTP / 2.x ACP auto-detected), `generic-cli` drivers.
- Deterministic `VoiceFormatter`.
- `skill-package/` templates, guided `aata setup` / `--resume`, `start`, `doctor`.

### Phase 2 — Full Multi-Agent & Verbal Security ✅ (implemented)
- Native `codex` (`codex exec --json`) and `hermes` / `http-agent` drivers.
- `confirm-write` with a strict 4-digit verbal PIN, pre-flight and mid-run gates, TTL and lockout.
- Live tool-progress narration and best-effort Alexa Progressive Responses.
- Optional Level-1 LLM-backed `VoiceFormatter` with deterministic fallback.
- `es-ES`, `es-MX`, `es-US`, `en-US` voice catalogs and interaction models.

### Phase 2 Gaps — Real-Device Fixes ✅ (implemented in PR #16)
- First-class `es-US`.
- `SwitchContextIntent` with a single `AMAZON.SearchQuery` `target`.
- OpenCode 2.4.x ACP tool-progress extraction and per-`toolCallId` deduplication.
- Contextual `LaunchRequest`, `sessions.resetOnLaunch = false`, and one-shot status/result utterances.
- Fail-closed `read-only` ACP guard and `doctor` warning for `requireMidRunPin` on OpenCode 2.x ACP.
- Strict 4-digit PIN across core, CLI and Alexa interaction models.

### AATA CLI Refactor ✅ (implemented)
- Public `aata-agents` package with `aata` and `aata-agents` executables.
- English-only guided setup, re-runnable reconciliation, resumable console/pairing flow.
- Typed config management with plans, backups, SHA-256 conflict detection, redaction, and safe skill-package projection.
- Fail-closed pairing-only listener and manual Alexa next steps.

### Phase 3 — Outbound Notifications & Bidirectional Mode
- Telegram / ntfy notifications for background completions and approval requests.
- Reverse `Agent → Alexa` via `alexa-mcp`.

### Phase 4 — Optional Universal Alexa Skill
- WebSocket Relay + OAuth 2.0 Account Linking for a single public skill.

---

## References

- [AGENTS.md](./AGENTS.md) — architecture rules and locked decisions.
- [docs/SPEC-phase1.md](./docs/SPEC-phase1.md) — Phase 1 specification (historical baseline).
- [docs/SPEC-phase2.md](./docs/SPEC-phase2.md) — Phase 2 specification (historical baseline).
- [docs/SPEC-phase2-gaps.md](./docs/SPEC-phase2-gaps.md) — real-device gap specification (#10–#15).
- [docs/SPEC-issues-17-18.md](./docs/SPEC-issues-17-18.md) — ACP replay isolation and read-only workspace UX (#17/#18).
- [docs/SPEC-aata-cli.md](./docs/SPEC-aata-cli.md) — AATA CLI, guided setup, safe config management, and skill-package projection.
- [docs/reviews/](./docs/reviews/) — code review reports (historical records).
- [alexa-agentes-guia.md](./alexa-agentes-guia.md) — initial research notes and Alexa limits.
- [`stablyai/orca`](https://github.com/stablyai/orca) — multi-agent orchestration and ACP/OpenCode reference.
- Fixed issues: [#2](https://github.com/Migueaali12/any-agent-to-alexa/issues/2) (interaction model), [#3](https://github.com/Migueaali12/any-agent-to-alexa/issues/3) (OpenCode 1.x/2.x), [#4](https://github.com/Migueaali12/any-agent-to-alexa/issues/4) (session semantics), [#10](https://github.com/Migueaali12/any-agent-to-alexa/issues/10)–[#15](https://github.com/Migueaali12/any-agent-to-alexa/issues/15) (real-device gaps), [#17](https://github.com/Migueaali12/any-agent-to-alexa/issues/17) (read-only workspace guidance), and [#18](https://github.com/Migueaali12/any-agent-to-alexa/issues/18) (ACP replay isolation).
