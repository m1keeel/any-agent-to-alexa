# Any Agent to Alexa (`any-agent-to-alexa`)

Open-source, self-hosted **voice-to-agent bridge** that connects AI coding and
assistant agents to **Amazon Alexa / Echo** devices. Supported agents include
**Claude Code**, **Codex**, **OpenCode**, **Antigravity**, **Hermes**,
**OpenClaw**, and any **ACP**, CLI, or HTTP agent.

Talk to your agents naturally:

> _"Alexa, tell Claude to list the open PRs in my backend repository."_
>
> _"Alexa, ask Codex how the tests are going."_
>
> _"Alexa, tell Hermes to summarize my to-dos for today."_

The public CLI is **`aata-agents`**, with the **`aata`** executable. Run it with
`npx aata-agents <command>`; no global install is required.

---

## Why aata

- **Zero firmware changes:** aata runs through an official Alexa Custom Skill on
  a stock Echo. Nothing is rooted, unlocked, flashed, or soldered, so there is no
  brick risk and no per-model firmware matrix. The install is reversible,
  survives Amazon updates, and keeps stock Alexa available for timers, music,
  routines, and multiroom.
- **Works with every Echo:** because integration happens at the skill layer,
  every Echo registered to your Amazon account works in the supported locales,
  including the newest models and updated firmware.
- **Multi-agent orchestration:** eight drivers behind one normalized contract,
  with voice aliases and fuzzy matching, independent sessions per
  `(user, agent, workspace)`, per-workspace execution policies, and the ability
  to switch agents between requests without losing each agent's context.
- **No extra hub required:** the bridge daemon, SQLite persistence, and Alexa
  endpoint run on your own machine. No Home Assistant, add-on, or dedicated
  satellite hardware is needed.

---

## Features

- **No AWS Lambda required:** the bridge daemon serves the Alexa skill HTTPS
  endpoint itself, with ASK signature/timestamp verification, exact
  `applicationId` validation, and a strict `userId` allowlist.
- **Live-call flow:** one-shot asks without a separate launch step, a short
  `live` launch greeting (or the full `guided` greeting), sticky active-agent
  follow-ups, `AMAZON.YesIntent` / `AMAZON.NoIntent` conversational handling, and
  an always-on reprompt for the full listening window.
- **Wait-with-Budget and Wait-on-Check:** fast answers are spoken in the same
  Alexa turn; `StatusIntent`, `ResultIntent`, and active-wait `YesIntent` can
  wait up to the sync budget for the final answer or the next milestone, keeping
  the call connected without depending on `alexacli`.
- **Warm ACP processes:** `acp`, `antigravity`, `hermes`, and OpenCode 2.x can
  keep idle ACP subprocesses warm between turns of the same call
  (`keepAliveMs`, default `120000`, `0` disables).
- **Eight drivers:** `acp`, `antigravity`, `claude-code`, `codex`, `hermes`,
  `opencode`, `http-agent`, and `generic-cli`, behind one normalized
  `AgentDriver` contract.
- **Version-aware OpenCode:** detects OpenCode 1.x and 2.x, keeps HTTP + SSE for
  1.x, delegates 2.x to ACP, and fails closed on version or transport conflicts.
- **Community-extensible i18n:** one locale manifest plus per-language JSON
  catalogs hold routing words, progress phrases, editor commands, and dialog;
  the four shipped locales share the same code path.
- **Voice routing:** configurable agent and workspace aliases with exact, compact,
  and fuzzy matching for speech-to-text noise, driven by locale catalogs.
- **Persistent jobs and sessions:** SQLite (`node:sqlite`) stores jobs, agent
  sessions, active context, pending approvals, and audit logs across short-lived
  Alexa turns.
- **Verbal security:** `confirm-write` uses a strict 4-digit verbal PIN with
  `scrypt` hashing, approval TTL, per-user lockout, pre-flight and mid-run gates,
  and a loopback `/api/approvals` endpoint.
- **Live narration and progress detail:** localized tool-progress narration
  with optional sanitized targets (`voice.progressDetail`: `off`, `general`, or
  `smart`), up to two phase-change Alexa Progressive Responses per turn, and
  Wait-on-Check milestone narration.
- **Echo-first notifications:** long-running jobs, failures, and mid-run
  approvals can be spoken on an Echo through `alexacli`, with quiet hours,
  device mapping, truncation, and all four locales. Optional throttled
  `job.progress` notifications are opt-in and suppressed while the user is
  actively polling by voice.
- **Generic webhooks:** JSON or ntfy-compatible text notifications with optional
  HMAC-SHA256 signing and bounded retries.
- **Reverse control:** `aata echo devices | speak | command | ask | bind` lets
  agents and users act on Echo devices, plus the shipped `skills/aata-echo/`
  Agent Skill for coding agents.
- **Agent-assisted setup:** composable non-interactive onboarding commands
  (`setup status`, `setup init`, `setup pair`, `skill configure`,
  `security users`, and non-interactive `echo setup`) plus the shipped
  `skills/aata-setup/` Agent Skill let coding agents inspect, configure, pair,
  and reconfigure AATA safely with `--json` output.
- **Voice-first output:** the deterministic Level-0 `VoiceFormatter` strips
  markdown, code, URLs, and long paths. An optional Level-1 LLM summarizer has a
  strict timeout and falls back to Level 0.
- **Four locales:** `es-ES`, `es-MX`, `es-US`, and `en-US`, including speech
  language, voice catalogs, interaction models, and Alexa fixtures, derived from
  a single manifest (`packages/core/src/voice/locales-manifest.json`).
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
│  Echo (alexacli) / webhook│ ◀─────────────────────────────── │  • VoiceFormatter (TTS summarizer)      │
└───────────────────────────┘                                  └──────────────────┬──────────────────────┘
                                                                                  │
                 ┌────────────────────────┬───────────────────────┬───────────────┴──────────┐
                 ▼                        ▼                       ▼                          ▼
        ┌─────────────────┐      ┌─────────────────┐     ┌─────────────────┐       ┌──────────────────┐
        │   ACP Driver    │      │ Claude/Codex/Agy│     │ OpenCode        │       │ Generic / HTTP   │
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
   turn. Otherwise it speaks the latest smart progress plus a brief continuation
   prompt and keeps the Alexa session open with a reprompt.
7. `StatusIntent`, `ResultIntent`, and an active-wait `AMAZON.YesIntent` use
   Wait-on-Check: they wait up to the sync budget for the final answer or the
   next milestone while streaming phase-change Progressive Responses.
8. When a background job later completes, fails, or needs approval, the
   notification dispatcher speaks the outcome on the bound Echo and/or posts a
   webhook. Synchronous answers never trigger a duplicate notification. Optional
   `job.progress` notifications are off by default and subdued during active
   voice polling.

### Session model

| Layer         | Scope                                                     | Persistence                                      |
| ------------- | --------------------------------------------------------- | ------------------------------------------------ |
| Alexa session | One short conversation with the Echo                      | Managed by Alexa; the bridge does not store it   |
| Bridge context| `activeAgentId`, `activeWorkspaceId`, `lastJobId`         | SQLite `user_context`, per `userId`              |
| Agent session | The agent's own session (ACP / OpenCode / CLI session id) | SQLite `sessions`, per `(userId, agentId, workspaceId)` |
| Job           | Prompt, status, full result, spoken result                | SQLite `jobs`                                    |

`LaunchRequest` keeps the conversation going by default. With
`sessions.resetOnLaunch: true` it deletes the user's agent sessions but keeps
`last_job_id`, so unrelated asks start fresh while _"read me the result"_ still
works. Sessions are never cleared while a job is queued, running, or waiting for a
PIN. `sessions.ttlMs` lazily expires idle sessions at ask time and disposes any
pooled driver process for that session.

Ephemeral conversational state (`pendingAction`: `confirm_new_session`,
`waiting_for_job`, `agent_followup`, `select_target`, or `confirm_action`) lives
only in Alexa `sessionAttributes`, never in SQLite. Switching agents preserves each agent's
session independently; `SwitchContextIntent` asks whether to start a new session
when the target already has one and only clears that agent on `Yes`. Switching
agents never copies or summarizes history between agents.

### Wait-with-Budget

- Default `syncBudgetMs`: **5000 ms** (configurable `1000–6500`).
- If the agent finishes inside the budget, the answer is spoken immediately.
- If not, Alexa hears a pending acknowledgement; the job keeps running and the
  result is available through status and result intents.
- The hard Alexa response limit is about 8 seconds, so 6500 ms is the practical
  maximum for the synchronous window.
- Every non-terminal skill response carries a `reprompt`, giving Alexa the full
  listening window instead of dropping the call after ~8 seconds.
- While a long job runs, `StatusIntent`, `ResultIntent`, and wait-mode
  `AMAZON.YesIntent` attach to the live run and wait for completion, an approval
  prompt, or the next progress milestone. A `No` releases the job for opt-in
  background notifications.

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
│   │       ├── outbound/     # alexacli provider, Echo/webhook channels, dispatcher
│   │       └── voice/        # prompt hints, TTS cleanup, progress, Level-1 summarizer
│   ├── drivers/              # acp, antigravity, claude-code, codex, hermes, opencode, http-agent, generic-cli
│   ├── alexa-skill/          # verifier, ASK handlers, progressive responses, skill-package/
│   ├── bridge-server/        # Fastify public webhook + loopback admin/approvals API
│   └── cli/                  # aata setup/start/doctor and typed config commands
├── tests/fixtures/alexa/     # Alexa RequestEnvelope fixtures for all locales
├── skills/aata-setup/        # Agent Skill for agent-assisted onboarding and reconfiguration
├── skills/aata-echo/         # Agent Skill for reverse Echo control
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
  verification; ASK CLI v2 `skill-package/` projection and opt-in `ask-cli`
  deployment.
- **Validation:** Zod for the bridge config and every driver config.
- **Persistence:** built-in `node:sqlite` (`DatabaseSync`, WAL, prepared
  statements).
- **Drivers:** ACP over stdio JSON-RPC, Antigravity `agy acp` (version-gated),
  Claude Code `stream-json`, Codex `exec --json`, Hermes ACP/HTTP, OpenCode 1.x
  HTTP + SSE / 2.x ACP, universal `http-agent`, and declarative `generic-cli`.
- **Echo outbound:** `buddyh/alexa-cli` (`alexacli`) invoked with explicit
  argument arrays and `shell: false`; Echo and webhook notification channels
  live in `core` and share one dispatcher.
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

#### Option A: Set up with your AI agent (One-Prompt)

Copy this prompt into your AI coding agent:

```text
Help me set up Any Agent to Alexa (AATA) on this machine using `npx aata-agents`.
Read the setup skill at:
https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/skills/aata-setup/SKILL.md
(If you cannot fetch URLs, run `npx aata-agents setup status --json` and `npx aata-agents --help` instead.)
Follow the non-interactive `--json` CLI workflow, ask me before changing my Amazon developer account or allowing a paired Alexa user ID, and never ask me to paste passwords, cookies, or tokens.
```

For persistent skill support, copy `skills/aata-setup/` into your agent's skills
directory.

#### Option B: Interactive CLI wizard (`npx aata-agents setup`)

The reviewed, English-only guided setup:

```bash
npx aata-agents setup
```

AATA writes local configuration and generates an AATA-managed `skill-package/`.
Interactive setup also offers opt-in automated skill deployment through Amazon's
official `ask-cli`; declining or failing falls back to the manual Alexa Developer
Console steps. Non-interactive `--yes` mode never installs binaries, launches
browser authentication, or calls SMAPI unless `--deploy-skill` is passed.

After completing the console steps (or the automated deploy) and exposing the
webhook, finish pairing:

```bash
npx aata-agents setup --resume
```

Scripts and agents can also compose onboarding step by step with
`npx aata-agents setup status --json`, `setup init`, `setup pair`,
`skill configure`, `security users`, and non-interactive `echo setup --yes --json`.

### Automated skill deployment (opt-in)

AATA can create or update your private `development`-stage Alexa skill through
Amazon's official ASK CLI v2. Amazon credentials stay inside `ask-cli`; AATA
never reads, stores, or logs them.

```bash
# Install ask-cli first: npm install -g ask-cli
npx aata-agents skill auth       # authenticate and list vendor IDs
npx aata-agents skill deploy     # create/update models, wait for builds, enable testing
npx aata-agents skill status     # compare remote state with local settings
```

`aata setup` can also deploy directly with `--deploy-skill`, and `aata locales` /
`aata invocation` remind you to run `aata skill deploy` after local changes.
Tailscale MagicDNS is detected read-only to suggest
`https://<magicdns>/alexa` and `tailscale funnel <port>`; when Tailscale is not
active, AATA prints the exact `cloudflared tunnel --url http://127.0.0.1:<port>`
fallback. AATA never starts or modifies a tunnel.

Only the development stage is managed: no skill deletion, no Store submission,
and no `live`-stage changes. The manual Alexa Developer Console workflow remains
fully supported.

During interactive setup, AATA offers optional Echo onboarding: it checks for
`alexacli`, can install it with Homebrew after confirmation, runs
`alexacli auth`, selects `defaultDevice`, and enables an `alexa-echo`
notification channel. Declining or any failure leaves the rest of setup intact.
Non-interactive `--yes` mode never installs binaries or starts browser auth.
When `--resume` captures an Echo `deviceId`, AATA offers to bind it to the
configured default device.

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
allowlist, loopback admin API, `confirm-write` usage, SQLite writability, driver
healthchecks, and a non-blocking `ask-cli` readiness check when
`alexa.publishing` is configured.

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

The manual console workflow is the fallback. To automate steps 2–5, run
`npx aata-agents skill auth` once and then `npx aata-agents skill deploy` (or
pass `--deploy-skill` to `aata setup`).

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
   - _"ask Claude to check the tests"_
   - _"check the time"_
   - _"how is it going"_
   - _"read me the result"_
   - _"start a new conversation"_
   - _"cancel the task"_

### Live-call conversation and one-shot usage

AATA supports asking an agent in a single utterance without first opening the
skill and waiting for a greeting:

> _"Alexa, dile a mi agente que OpenCode revise los tests."_
>
> _"Alexa, ask my agent to have OpenCode check the tests."_

After the first ask, `user_context.active_agent_id` keeps the active agent
sticky: follow-up utterances such as _"ahora consulta qué versión de node está
instalada"_ or _"check the tests again"_ route to the same agent and its stored
session without repeating `"dile a <agent>"` / `"ask <agent>"`. Resumed sessions
send the clean user prompt to the driver without re-injecting the prompt
instruction, saving tokens and latency.

You can switch context with guided two-step phrases such as _"cambia de agente"_ /
_"cambia de proyecto"_ (Spanish) or _"switch agent"_ / _"switch project"_
(English). AATA lists up to five numbered options (for example _"1, Claude; 2,
OpenCode"_) and accepts either the number (_"option 2"_ / _"opción 2"_) or the
name. When only one alternative exists, it asks for a yes/no confirmation; an
unrecognized target also falls back to the numbered list instead of a dead end.

`voice.dialogStyle` selects the launch behavior:

```json
{
  "voice": {
    "dialogStyle": "live",
    "progressDetail": "smart"
  }
}
```

- `"live"` (default): short greeting controlled by `getActiveContext` —
  `"{agent} is on the line. Go ahead."` / `"Te escucho."`, or `"Which agent
  would you like to talk to?"` when no agent is active — always with a subtle
  reprompt.
- `"guided"`: the full `welcome` / `welcomeReprompt` explanation.

`voice.progressDetail` controls spoken progress detail:

- `"off"`: generic working text only.
- `"general"`: category phrases only (e.g. _"Claude is editing code"_).
- `"smart"` (default): localized target-aware phrases using sanitized targets
  only (file basename, safe base command, or web host); sensitive filenames,
  flags, arguments, paths, credentials, and query strings are never spoken.

Progressive Responses send at most `alexa.progressiveResponse.maxDirectives`
(default `2`, range `1..3`) phase-change directives per turn, spaced by
`minUpdateIntervalMs` (default `2400`) after the first `delayMs` (default
`1200`), and never repeat identical speech. `AMAZON.YesIntent` never approves a
`needs_approval` job or bypasses the 4-digit PIN gate; `"Yes"`/`"Sí"` during
`agent_followup` is forwarded through the normal policy pipeline.

#### Speaking naturally with Alexa carriers

Alexa requires a carrier phrase around every `AMAZON.SearchQuery` slot and
strips that phrase before filling `intent.slots.query.value`. AATA therefore
uses only non-semantic wrapper phrases in the interaction models; an action
verb or question word placed in the carrier position would be silently
dropped before it reaches the agent or the audit log. Keep the wrapper
neutral and put the full request after it:

- Spanish: _"dile a Claude que revise los tests"_ / _"dime qué archivos hay"_ /
  _"ahora crea una lista de tareas"_.
- English: _"tell Claude to check the tests"_ / _"tell me what files exist"_ /
  _"now create a task list"_.

When an agent ends with a follow-up question, say _"no"_ to decline it: AATA
keeps the call open with a neutral acknowledgement and does not create a job
or ask for a PIN. To end the call, say _"salir"_ or _"cerrar"_ (Spanish) or
_"stop"_, _"close"_, or _"exit"_ (English).

#### ACP keep-alive pool

ACP-backed drivers (`acp`, `antigravity`, `hermes`, and OpenCode 2.x) keep idle
subprocesses warm for consecutive turns of the same conversation to remove
cold-start latency:

```json
{
  "agents": {
    "opencode": {
      "driver": "opencode",
      "displayName": "OpenCode",
      "aliases": ["opencode"],
      "driverConfig": {
        "keepAliveMs": 120000
      }
    }
  }
}
```

- `keepAliveMs` defaults to `120000` (2 minutes); `0` disables pooling and
  restores spawn-per-turn behavior.
- Warm processes are isolated by command/args, normalized `cwd`, `securityMode`,
  session options, env, MCP servers, and bound session id; a `read-only` process
  is never reused for `confirm-write` or `auto`.
- At most 4 idle processes are retained (LRU eviction); idle children terminate
  on TTL expiry, error, cancel, session disposal, eviction, or daemon shutdown.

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

## Echo Notifications and Reverse Control

Outbound Echo support is optional and disabled by default. It uses
[`buddyh/alexa-cli`](https://github.com/buddyh/alexa-cli) (`alexacli`, MIT) as a
subprocess provider, so the bridge never bundles Amazon login or cookie code.

```bash
brew install buddyh/tap/alexacli
# or
go install github.com/buddyh/alexa-cli/cmd/alexa@latest

alexacli auth
alexacli devices --json
```

Enable it in `~/.any-agent-alexa/config.json`:

```json
{
  "outbound": {
    "alexa": {
      "enabled": true,
      "provider": "alexacli",
      "binary": "alexacli",
      "timeoutMs": 15000,
      "mode": "speak",
      "defaultDevice": "Office",
      "deviceMap": {
        "amzn1.ask.device.XXXXXXXX": "Office"
      },
      "quietHours": {
        "enabled": true,
        "start": "23:00",
        "end": "08:00",
        "timezone": "Europe/Madrid"
      }
    }
  },
  "notifications": {
    "enabled": true,
    "events": ["job.completed", "job.failed", "job.needs_approval"],
    "includeResultText": true,
    "maxSpokenChars": 300,
    "progress": {
      "enabled": false,
      "minIntervalMs": 20000,
      "onlyOnPhaseChange": true,
      "maxUpdatesPerJob": 3
    },
    "channels": [
      { "id": "echo-default", "type": "alexa-echo", "enabled": true },
      {
        "id": "ntfy-alerts",
        "type": "webhook",
        "enabled": true,
        "url": "https://ntfy.sh/my-private-topic",
        "format": "text",
        "headers": { "Priority": "default" },
        "timeoutMs": 5000,
        "maxRetries": 1
      }
    ]
  }
}
```

`mode: "announce"` broadcasts to every Echo and does not require a device.
`mode: "speak"` resolves the target from `deviceMap[ASK deviceId]` first, then
`defaultDevice`. Config validation is fail-closed: an enabled `speak` setup
without a target, invalid quiet-hours times or IANA timezones, duplicate channel
ids, invalid webhook URLs, and an enabled `alexa-echo` channel without
`outbound.alexa.enabled` are rejected at load time.

Asynchronous jobs that exceed `syncBudgetMs` notify on completion, failure, or a
mid-run approval. Optional throttled progress notifications require explicitly
adding `"job.progress"` to `events` (or a channel's `events`) and setting
`notifications.progress.enabled: true`; they are off by default. While the user
is actively polling by voice within the poll grace window (unless they said
`No` to keep waiting), progress notifications are suppressed. `minIntervalMs`
(5000–120000), `onlyOnPhaseChange`, and `maxUpdatesPerJob` (1–10) bound delivery.
Synchronous answers never notify twice. Delivery is fire-and-forget, audited as
`notification.dispatch`, and can never fail a job or delay an Alexa turn.
Webhook retries cover network errors, timeouts, `429`, and `5xx`; `4xx` errors
are not retried. Secrets, auth headers, and Amazon tokens are never logged.

### `aata echo`

```bash
aata echo devices --json
aata echo speak "Deployment finished successfully." -d "Office"
aata echo speak "Dinner is ready!" --announce
aata echo command "turn off the lights" -d "Kitchen"
aata echo ask "what is the temperature" -d "Kitchen" --json
aata echo bind --device "Office"
```

`aata echo bind` reads the last ASK device id observed by the bridge (or
`--ask-device-id`), verifies the Echo name through `alexacli devices --json`, and
writes `outbound.alexa.deviceMap` through the same atomic config writer as every
other typed command. Restart `aata start` after config changes.

`aata doctor` checks `alexacli` presence and authentication, verifies
`defaultDevice`, and warns about notifications without enabled channels or
plain-HTTP webhooks to non-loopback hosts.

### Agent Skill

Coding agents can use the shipped setup skill at
[`skills/aata-setup/SKILL.md`](./skills/aata-setup/SKILL.md) for agent-assisted
first-run onboarding, resume, and day-2 reconfiguration through the
non-interactive `--json` CLI workflow, and the reverse-control skill at
[`skills/aata-echo/SKILL.md`](./skills/aata-echo/SKILL.md). Install or copy them
into the agent's skills directory and point them at the same config:

```bash
npx aata-agents setup status --json
npx aata-agents setup --resume --user-id <userId> --yes --json
npx aata-agents echo devices --json
npx aata-agents echo speak "Tests are green." -d "Office"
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
  transcripts are never interpolated into a shell string. The same rule applies
  to `alexacli` outbound calls.
- **Outbound isolation:** notification delivery is asynchronous and audited.
  Webhook secrets are used only for HMAC-SHA256 signing; they are never logged
  or returned by `/api/*`. A failing Echo or webhook never fails a job or delays
  `POST /alexa`.
- **Execution policy:** `read-only` and `auto` execute, while `confirm-write`
  requires a strict 4-digit verbal PIN with pre-flight and mid-run approval gates.
  PINs are stored only as salted `scrypt` hashes; approvals have a TTL, wrong
  attempts trigger a per-user lockout, and pending approvals can also be resolved
  through the loopback admin API.
- **Read-only caveat:** enforcement is per driver. `claude-code` uses
  `--permission-mode plan`; `acp` allows read/search/think and fails closed on
  write or execute tool calls; `opencode` 1.x rejects permission requests and 2.x
  inherits the ACP guard; `generic-cli` does not enforce read-only by itself.
- **Progress target sanitization:** spoken progress targets are fail-closed.
  Only plain basenames (rejecting `.env`, keys, tokens, credentials, and other
  sensitive filenames), safe base commands, and hostnames (no credentials,
  query, path, or IP literals) can be spoken; paths, flags, arguments, env vars,
  and URLs with queries never reach speech or SQLite.
- **ACP pool isolation:** warm processes are keyed by `(configFingerprint, cwd,
  securityMode, sessionId)` plus env and MCP servers; different security modes
  never share a process, and TTL expiry, errors, cancellation, eviction, session
  disposal, and shutdown all terminate children.
- **Platform reserved words and PINs stay immutable:** Amazon reserved wake
  words (`alexa`, `amazon`, `echo`, `skill`, `app`) stay hardcoded in TypeScript,
  and `AMAZON.YesIntent` can never resolve a pending approval or skip a PIN gate.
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

- **core:** config fail-closed cases, SQLite migrations (including progress
  target columns) and recovery, locale manifest/catalog parity and custom
  community locales, router matching and ambiguity, leading-agent parsing,
  policy and PIN behavior, sticky context and session clearing, JobManager
  sync/async/timeout/cancel and Wait-on-Check flows, progress sanitization and
  `progressDetail` modes, VoiceFormatter, quiet hours, outbound providers and
  channels, and opt-in progress notification throttling/suppression rules.
- **drivers:** Claude NDJSON target extraction, ACP JSON-RPC over stdio (session
  load, replay isolation, retries, permission gates, keep-alive reuse, isolation,
  TTL/LRU/cancel/dispose/shutdown, `keepAliveMs: 0`), Antigravity
  version/handshake/error mapping, Codex JSONL target extraction, Hermes
  version/env/ACP, HTTP agent modes, OpenCode 1.x SSE and 2.x ACP matrices,
  generic-cli injection checks.
- **alexa-skill:** verifier behavior, every request and intent fixture in all four
  locales, interaction-model contracts (including `AMAZON.YesIntent` /
  `AMAZON.NoIntent`, one-shot carriers, and zero sample collisions), live/guided
  launch greetings, reprompts, live-call state machine and PIN safety,
  multi-step progressive responses, Wait-on-Check handlers, device-id
  forwarding, agent parsing, skill-package structure including
  `sslCertificateType`, the `ask-cli` publisher with a fake `ask` binary,
  deployment polling, and remote drift detection.
- **bridge-server:** Fastify `inject()` tests for health, Alexa, admin, approvals,
  device inspection, bearer auth, and listener lifecycle.
- **cli:** command tree and binaries, guided setup and resume, typed config
  commands, `aata echo` with a fake `alexacli`, `aata skill auth|deploy|status`
  with a fake `ask` binary, Tailscale/Cloudflare tunnel detection, opt-in setup
  deployment, outbound doctor checks, Echo onboarding and auto-bind, redaction,
  plans/backups/conflicts, setup-state persistence, and English next steps.

`pnpm typecheck` runs `tsc -p tsconfig.typecheck.json --noEmit` and covers
`packages/*/src`, `packages/*/test`, `vitest.config.ts`, and `vitest.setup.ts`.
`pnpm build` (`tsc -b`) still builds `src/` only.

### Adding a Locale

Community contributions for phrases or new languages primarily touch JSON:

1. Add one entry to `packages/core/src/voice/locales-manifest.json` with
   `locale`, `voiceCatalog`, `language`, `region`, `label`, and
   `defaultInvocationName`. Extend the `SupportedLocale` literal union in
   `packages/core/src/voice/locales-manifest.ts` if you add a new locale tag.
   `InvocationNamesSchema` derives its locale keys from this manifest.
2. Copy `packages/core/src/voice/locales/en.json` to
   `locales/<voiceCatalog>.json` (for example `pt.json`) and translate every
   message, formatter, dialog, routing, and invocation key. Keep every key and
   placeholder identical to `en.json`; all matching arrays are plain literal
   strings (they are escaped before compilation).
3. Register a new voice catalog in `packages/core/src/voice/catalog.ts`:
   import `./locales/<voiceCatalog>.json` with `{ type: 'json' }` and add
   `['<voiceCatalog>', <catalogJson>]` to `BUILTIN_LOCALES`. Without this step
   the JSON file is never loaded at runtime. Regional locales that reuse an
   existing `voiceCatalog` do not need a new catalog import.
4. Add `packages/alexa-skill/skill-package/interactionModels/custom/<locale>.json`
   with the required intents (including `AMAZON.YesIntent` and
   `AMAZON.NoIntent`), one-shot carriers, and no duplicate sample strings across
   intents. Add the locale to `skill-package/skill.json` publishing locales.
5. Update locale-specific fixtures under `tests/fixtures/alexa/` and run
   `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm build`, and
   `pnpm test`.

Amazon platform wake words stay hardcoded in TypeScript and cannot be weakened
by a locale JSON. The CLI locale catalog and speech-language mapping derive from
the manifest automatically.

### Publishing

The public CLI package is `aata-agents`; internal `@any-agent-alexa/*` runtime
packages are published publicly in dependency order. Before release:

```bash
pnpm clean
pnpm build
pnpm verify:packs
pnpm typecheck
pnpm test
```

`pnpm verify:packs` inspects the packed tarballs for `workspace:*` dependencies,
dangling source maps, required license/readme files, both `aata` binaries, and
the bundled `alexa-skill/skill-package` templates. To inspect or keep the
tarballs locally, use `pnpm pack:packages`, which filters `./packages/*` and
excludes the private root package.

Before publishing the internal packages in topological order (or via
`pnpm -r publish`), the `@any-agent-alexa` npm scope/organization must exist and
grant publish access to the maintainer account. Publishing is always an explicit
maintainer action.

---

## Current Limitations and Roadmap

Current limitations:

- Configuration changes do not hot-reload a running daemon; restart `aata start`.
- AATA modifies a user's Amazon developer account only on explicit opt-in with
  confirmation via `ask-cli` (`aata skill deploy` or the opt-in prompt during
  `aata setup`). Non-interactive `--yes` mode in `aata setup` never installs
  binaries, launches browser authentication, or calls SMAPI unless
  `--deploy-skill` is explicitly passed. The manual console workflow remains
  supported as a fallback.
- Automated skill deployment manages only the `development` stage: no skill
  deletion, no Store submission, and no `live`-stage changes.
- Echo notifications and reverse control require a separately installed
  `alexacli` and an authenticated Amazon session; `aata setup` can assist but
  never bundles the binary or automates account changes in `--yes` mode.
- `alexa-mcp`, Relay/OAuth, and Docker packaging are not implemented.
- `skill.json` keeps the `https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa` placeholder
  until setup receives an endpoint.

Roadmap:

- **Phase 4:** optional Relay plus OAuth 2.0 account linking for a universal
  Alexa skill, and an optional `alexa-mcp` wrapper.
- **Packaging:** Docker image for VPS deployments.

---

## References

- [AGENTS.md](./AGENTS.md) — architecture rules, security invariants, and
  engineering conventions.
- [`stablyai/orca`](https://github.com/stablyai/orca) — multi-agent orchestration
  and ACP/OpenCode reference.
