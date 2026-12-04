# Any Agent to Alexa (`any-agent-to-alexa`)

Open-source, self-hosted **voice-to-agent bridge** that connects AI coding and
assistant agents to **Amazon Alexa / Echo** devices. Supported agents include
**Claude Code**, **Codex**, **OpenCode**, **Hermes**, **OpenClaw**, and any
**ACP**, CLI, or HTTP agent.

Talk to your agents naturally:

> _«Alexa, dile a Claude que cuáles son las PRs abiertas de mi repositorio backend.»_
>
> _«Alexa, pregunta a Codex cómo van los tests.»_
>
> _«Alexa, dile a Hermes que resuma mis pendientes de hoy.»_

The public CLI is **`aata-agents`**, with the **`aata`** executable. Run it with
`npx aata-agents <command>`; no global install is required.

---

## Features

- **No AWS Lambda required:** the bridge daemon serves the Alexa skill HTTPS
  endpoint itself, with ASK signature/timestamp verification, exact
  `applicationId` validation, and a strict `userId` allowlist.
- **Wait-with-Budget:** fast answers are spoken in the same Alexa turn; longer
  jobs continue in the background and are available through status and result
  intents.
- **Seven drivers:** `acp`, `claude-code`, `codex`, `hermes`, `opencode`,
  `http-agent`, and `generic-cli`, behind one normalized `AgentDriver` contract.
- **Version-aware OpenCode:** detects OpenCode 1.x and 2.x, keeps HTTP + SSE for
  1.x, delegates 2.x to ACP, and fails closed on version or transport conflicts.
- **Voice routing:** configurable agent and workspace aliases with exact, compact,
  and fuzzy matching for speech-to-text noise.
- **Persistent jobs and sessions:** SQLite (`node:sqlite`) stores jobs, agent
  sessions, active context, pending approvals, and audit logs across short-lived
  Alexa turns.
- **Verbal security:** `confirm-write` uses a strict 4-digit verbal PIN with
  `scrypt` hashing, approval TTL, per-user lockout, pre-flight and mid-run gates,
  and a loopback `/api/approvals` endpoint.
- **Live narration:** localized tool-progress narration and best-effort Alexa
  Progressive Responses while a job is running.
- **Voice-first output:** the deterministic Level-0 `VoiceFormatter` strips
  markdown, code, URLs, and long paths. An optional Level-1 LLM summarizer has a
  strict timeout and falls back to Level 0.
- **Four locales:** `es-ES`, `es-MX`, `es-US`, and `en-US`, including speech
  language, voice catalogs, interaction models, and Alexa fixtures.
- **Full CLI:** `aata setup`, `aata setup --resume`, `aata start`, `aata doctor`,
  and typed commands for agents, workspaces, locales, security, invocation names,
  and configuration.

---

## Architecture Overview

```text
┌───────────────────────────┐        HTTPS (signed ASK)        ┌─────────────────────────────────────────┐
│   Amazon Echo / Alexa     │ ───────────────────────────────▶ │        Bridge Daemon (Node/TS)          │
│   Custom Skill (no Lambda)│ ◀─────────────────────────────── │  • ASK signature & userId verifier      │
└───────────────────────────┘     Wait-with-Budget (~5 s)      │  • Router (agent × workspace alias)     │
                                                               │  • Policy (read-only/confirm-write/auto)│
┌───────────────────────────┐     Outbound notifications       │  • Async Job Queue (SQLite)             │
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

1. Alexa sends a signed JSON request to `POST /alexa` over HTTPS (Cloudflare
   Tunnel, Tailscale Funnel, or a VPS reverse proxy).
2. Fastify keeps the raw request body for ASK signature verification, then
   validates the `applicationId` and `userId` allowlist.
3. `ask-sdk-core` routes the intent to a handler. Handlers only translate between
   Alexa and `BridgeGateway`; they contain no agent logic.
4. `JobManager.ask()` resolves the agent and workspace, enforces policy, persists
   a job, and starts the driver.
5. Driver events (`session_bound`, `progress`, `completed`, `error`,
   `needs_approval`) update SQLite.
6. If the job finishes within `syncBudgetMs`, Alexa speaks the answer in the same
   turn. Otherwise it speaks a pending acknowledgement and the job continues in
   the background.
7. `StatusIntent` and `ResultIntent` read the latest job from SQLite, so answers
   remain available after the Alexa session closes.

### Session model

| Layer         | Scope                                                     | Persistence                                      |
| ------------- | --------------------------------------------------------- | ------------------------------------------------ |
| Alexa session | One short conversation with the Echo                      | Managed by Alexa; the bridge does not store it   |
| Bridge context| `activeAgentId`, `activeWorkspaceId`, `lastJobId`         | SQLite `user_context`, per `userId`              |
| Agent session | The agent's own session (ACP / OpenCode / CLI session id) | SQLite `sessions`, per `(userId, agentId, workspaceId)` |
| Job           | Prompt, status, full result, spoken result                | SQLite `jobs`                                    |

`LaunchRequest` keeps the conversation going by default. With
`sessions.resetOnLaunch: true` it deletes the user's agent sessions but keeps
`last_job_id`, so unrelated asks start fresh while _«léeme el resultado»_ still
works. Sessions are never cleared while a job is queued, running, or waiting for a
PIN. `sessions.ttlMs` lazily expires idle sessions at ask time.

### Wait-with-Budget

- Default `syncBudgetMs`: **5000 ms** (configurable `1000–6500`).
- If the agent finishes inside the budget, the answer is spoken immediately.
- If not, Alexa hears a pending acknowledgement; the job keeps running and the
  result is available through status and result intents.
- The hard Alexa response limit is about 8 seconds, so 6500 ms is the practical
  maximum for the synchronous window.

---

## Repository Structure

```text
any-agent-to-alexa/
├── packages/
│   ├── core/                 # contracts, config, SQLite, router, policy, jobs, voice
│   │   └── src/
│   │       ├── contracts/    # AgentDriver, BridgeGateway, JobRecord, NormalizedEvent
│   │       ├── config/       # Zod schema, config loader, fail-closed validation
│   │       ├── storage/      # node:sqlite store, migrations, crash recovery
│   │       ├── router/       # agent/workspace resolution and fuzzy matching
│   │       ├── policy/       # PIN hashing, lockout, execution modes
│   │       ├── jobs/         # orchestration, approvals, wait-with-budget, cancel
│   │       └── voice/        # prompt hints, TTS cleanup, progress, Level-1 summarizer
│   ├── drivers/              # acp, claude-code, codex, hermes, opencode, http-agent, generic-cli
│   ├── alexa-skill/          # verifier, ASK handlers, progressive responses, skill-package/
│   ├── bridge-server/        # Fastify public webhook + loopback admin/approvals API
│   └── cli/                  # aata setup/start/doctor and typed config commands
├── tests/fixtures/alexa/     # Alexa RequestEnvelope fixtures for all locales
├── docs/                     # active specification documents
├── AGENTS.md                 # architecture rules and engineering conventions
└── README.md
```

Strict dependency DAG:

```text
cli ──▶ bridge-server ──▶ alexa-skill ──▶ core
                     ├──▶ drivers     ──▶ core
```

`core` depends only on `zod` and Node built-ins. `drivers` depends only on `core`.
`alexa-skill` depends only on `core` plus the ASK SDK packages.

## Tech Stack

- **Runtime:** Node.js 22.13+ / TypeScript strict ESM (`NodeNext`, project
  references).
- **Monorepo:** pnpm workspaces, `tsc -b`, and Vitest.
- **Tooling:** ESLint 9 flat config and Prettier for linting and formatting.
- **HTTP server:** Fastify 5 with Pino structured logging and two isolated
  listeners.
- **Alexa:** `ask-sdk-core` plus `ask-sdk-express-adapter` signature and timestamp
  verification; ASK CLI v2 `skill-package/`.
- **Validation:** Zod for the bridge config and every driver config.
- **Persistence:** built-in `node:sqlite` (`DatabaseSync`, WAL, prepared
  statements).
- **Drivers:** ACP over stdio JSON-RPC, Claude Code `stream-json`, Codex
  `exec --json`, Hermes ACP/HTTP, OpenCode 1.x HTTP + SSE / 2.x ACP, universal
  `http-agent`, and declarative `generic-cli`.
- **Deployment:** local CLI plus Tailscale Funnel, Cloudflare Tunnel, or a VPS
  reverse proxy. Docker is planned.

---

## Quick Start

### Prerequisites

- Node.js **>= 22.13** (verified with Node 24)
- pnpm **>= 9** (verified with pnpm 12.6)
- An Amazon developer account and an Echo device or the developer-console
  simulator
- A public HTTPS endpoint: **Tailscale Funnel**, **Cloudflare Tunnel**, or a VPS
  reverse proxy

### Install and build from source

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

The full suite is offline: no Echo device, live agent calls, or paid APIs are
required.

### Set up the bridge

The recommended path is the reviewed, English-only guided setup:

```bash
npx aata-agents setup
```

AATA writes local configuration and generates an AATA-managed `skill-package/`,
then prints the manual Alexa Developer Console steps. It does **not** change your
Amazon account.

After completing the console steps and exposing the webhook, finish pairing:

```bash
npx aata-agents setup --resume
```

For automation, supply known Alexa IDs and an explicit scope:

```bash
npx aata-agents setup \
  --config ~/.any-agent-alexa/config.json \
  --agent generic-cli \
  --locale en-US \
  --application-id amzn1.ask.skill.XXXXXXXX \
  --user-id amzn1.ask.account.XXXXXXXX \
  --yes --json
```

Run diagnostics:

```bash
npx aata-agents doctor --config ~/.any-agent-alexa/config.json
```

`doctor` checks Node and `node:sqlite`, config validity, signature bypass,
allowlist, loopback admin API, `confirm-write` usage, SQLite writability, and
driver healthchecks.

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

Keep `/api/*` private; it can read prompts and results and cancel jobs.

### Configure the Alexa skill

1. Run `aata setup` first; it prints the exact console URL and per-locale paths.
2. Create a **Custom** skill in the Alexa Developer Console with **Provision your
   own** hosting.
3. For each enabled locale, open **CUSTOM → Interaction Model → JSON Editor** and
   paste the generated model from
   `~/.any-agent-alexa/skill-package/interactionModels/custom/<locale>.json`, then
   **Save Model** and **Build Model**.
4. Set **Endpoint → HTTPS** to the endpoint printed by setup (an HTTPS URL ending
   in `/alexa`) and choose a certificate option matching your tunnel certificate.
5. Enable **Development** testing for your account.
6. Run `aata setup --resume` and make a request from the simulator or an Echo.
   AATA shows the verified `userId` and asks for local confirmation before adding
   it to `allowedUserIds`.
7. Start `aata start` and expose only port `3456`, never the admin API on `3457`.
8. Test:
   - _«dile a Claude que revise los tests»_ / _"ask Claude to check the tests"_
   - _«pregunta qué hora es»_ / _"check the time"_
   - _«cómo va»_ / _"how is it going"_
   - _«léeme el resultado»_ / _"read me the result"_
   - _«nueva conversación»_ / _"start a new conversation"_
   - _«cancela la tarea»_ / _"cancel the task"_

### OpenCode 1.x and 2.x

The native `opencode` driver supports both generations from one agent entry:

- It runs `<opencodeBinary> --version` (no shell, short timeout) and enforces
  OpenCode 1.x >= `1.18.31` or 2.x >= `2.0.14`.
- **1.x** uses HTTP + SSE (`/session`, `/event`, `/prompt_async`,
  `/global/health`).
- **2.x** delegates to the ACP driver as `<binary> acp`, with
  `OPENCODE_CLIENT=acp` and `OPENCODE_ENABLE_QUESTION_TOOL=false`.
- `version: "auto"` follows the detected major; explicit `version` or `transport`
  conflicts fail closed with `OPENCODE_VERSION_MISMATCH` or
  `OPENCODE_TRANSPORT_MISMATCH`.
- Detection runs on the bridge host, so the selected `opencodeBinary` must be
  installed locally, even when `baseUrl` points at a remote OpenCode 1.x server.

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

ACP does not accept model or agent flags from the bridge. OpenCode reads them
from the project or global `opencode.json`. Use a paid model to avoid the
free-model privacy refusal:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/deepseek-v4.1-flash",
  "instructions": ["AGENTS.md"]
}
```

---

## Security Model

- **Fail-closed Alexa auth:** signature plus timestamp verification, exact
  `applicationId`, and a `userId` allowlist. `devBypassSignature` is rejected when
  `NODE_ENV=production`.
- **Dual listeners:** the public listener exposes only `/alexa` and `/healthz`;
  `/api/*` lives on a separate loopback-only listener.
- **Local admin API:** optional bearer token compared with `timingSafeEqual`.
  Without a token, any local process can read job prompts and results.
- **No shell injection:** every subprocess driver uses
  `spawn(command, args, { shell: false })` with explicit argument arrays. Voice
  transcripts are never interpolated into a shell string.
- **Execution policy:** `read-only` and `auto` execute, while `confirm-write`
  requires a strict 4-digit verbal PIN with pre-flight and mid-run approval gates.
  PINs are stored only as salted `scrypt` hashes; approvals have a TTL, wrong
  attempts trigger a per-user lockout, and pending approvals can also be resolved
  through the loopback admin API.
- **Read-only caveat:** enforcement is per driver. `claude-code` uses
  `--permission-mode plan`; `acp` allows read/search/think and fails closed on
  write or execute tool calls; `opencode` 1.x rejects permission requests and 2.x
  inherits the ACP guard; `generic-cli` does not enforce read-only by itself.
- **Never expose agent ports or `/api/*`:** only the public webhook sits behind the
  tunnel.

---

## Development and Testing

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test            # full offline suite
pnpm test:watch      # watch mode
```

Package coverage:

- **core:** config fail-closed cases, SQLite migrations and recovery, router
  matching and ambiguity, leading-agent parsing, policy and PIN behavior,
  JobManager sync/async/timeout/cancel flows, session lifecycle, VoiceFormatter.
- **drivers:** Claude NDJSON, ACP JSON-RPC over stdio (session load, replay
  isolation, retries, permission gates), Codex JSONL, Hermes version/env/ACP,
  HTTP agent modes, OpenCode 1.x SSE and 2.x ACP matrices, generic-cli injection
  checks.
- **alexa-skill:** verifier behavior, every request and intent fixture in all four
  locales, agent parsing, progressive responses, PIN confirmation, and
  skill-package structure.
- **bridge-server:** Fastify `inject()` tests for health, Alexa, admin, approvals,
  bearer auth, and listener lifecycle.
- **cli:** command tree and binaries, guided setup and resume, typed config
  commands, redaction, plans/backups/conflicts, setup-state persistence, and
  English next steps.

`packages/*/tsconfig.json` includes only `src/**/*.ts`, so `pnpm typecheck` does
not typecheck test files; Vitest transpiles them without typechecking.

### Publishing

The public CLI package is `aata-agents`; internal `@any-agent-alexa/*` runtime
packages are published publicly in dependency order. Before release:

```bash
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm --recursive pack --pack-destination ./artifacts/packs
```

Inspect the tarballs for `workspace:*`, both `aata` binaries, and the bundled
`alexa-skill/skill-package` templates. Publishing is always an explicit
maintainer action.

---

## Current Limitations and Roadmap

Current limitations:

- Configuration changes do not hot-reload a running daemon; restart `aata start`.
- Pairing requires manual Alexa Developer Console steps. AATA never automates
  changes in your Amazon account.
- Phase 3 and Phase 4 features are not implemented: outbound notifications,
  `alexa-mcp`, Relay/OAuth, and Docker packaging.
- `skill.json` keeps the `https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa` placeholder
  until setup receives an endpoint.

Roadmap:

- **Phase 3:** outbound notifications (Telegram / ntfy) and reverse
  `Agent → Alexa` control through `alexa-mcp`.
- **Phase 4:** optional Relay plus OAuth 2.0 account linking for a universal
  Alexa skill.
- **Packaging:** Docker image for VPS deployments.

---

## References

- [AGENTS.md](./AGENTS.md) — architecture rules, security invariants, and
  engineering conventions.
- [`stablyai/orca`](https://github.com/stablyai/orca) — multi-agent orchestration
  and ACP/OpenCode reference.
