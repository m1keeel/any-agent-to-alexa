<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img src="docs/assets/logo-light.svg" alt="Any Agent to Alexa logo" width="160" />
</picture>

# Any Agent to Alexa

**Self-hosted voice-to-agent bridge for every Amazon Echo — no firmware hacks, no AWS Lambda.**

Talk naturally to **Claude Code**, **Codex**, **OpenCode**, **Antigravity**, **Hermes**, **OpenClaw**,<br />
or any **ACP**, CLI, or HTTP agent straight from a stock Alexa device.

[![CI](https://img.shields.io/github/actions/workflow/status/m1keeel/any-agent-to-alexa/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI)](https://github.com/m1keeel/any-agent-to-alexa/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/aata-agents?style=flat-square&logo=npm&logoColor=white&color=00B8F0)](https://www.npmjs.com/package/aata-agents)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%20ESM-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Locales](https://img.shields.io/badge/locales-en--US%20%7C%20es--ES%20%7C%20es--MX%20%7C%20es--US-7C3AED?style=flat-square)](packages/core/src/voice/locales-manifest.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

<p>
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#supported-agents">Supported Agents</a> ·
  <a href="#live-call--wait-with-budget">Live-Call Flow</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#documentation">Docs</a>
</p>

</div>

---

## Talk to Your Agents Naturally

> _"Alexa, tell Claude to list the open PRs in my backend repository."_
>
> _"Now ask it to check why the auth tests are failing."_ *(sticky follow-up — no need to repeat the agent name)*
>
> _"Alexa, ask Codex how the build is going."_
>
> _"Alexa, tell Hermes to summarize my to-dos for today."_

The public CLI is **`aata-agents`** (executable **`aata`**). Install the standalone native binary for a zero-dependency setup, or run everything with `npx aata-agents <command>` — no global install required.

---

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <img alt="Any Agent to Alexa architecture: Stock Amazon Echo talks over signed HTTPS to the local Node/TypeScript Bridge Daemon, which routes through 8 normalized agent drivers and sends optional async alerts to Echo or webhooks." src="docs/assets/architecture-light.svg" />
</picture>

### Why AATA

- **Zero firmware changes:** runs through an official Custom Alexa Skill on any stock Echo. Nothing is rooted, unlocked, flashed, or soldered — stock Alexa stays intact for timers, music, routines, and multiroom.
- **No AWS Lambda or extra hub:** the local Bridge Daemon serves `POST /alexa` directly behind Tailscale Funnel, Cloudflare Tunnel, or a VPS reverse proxy, with SQLite (`node:sqlite`) persistence built in.
- **Live-call conversational UX:** one-shot asks, sticky active-agent follow-ups, guided agent/project switching, always-on reprompts, sanitized smart progress narration, and warm ACP process pooling (`keepAliveMs`).
- **Security-first by default:** fail-closed ASK signature/timestamp verification, strict `allowedUserIds` allowlist, per-workspace execution policies (`read-only`, `confirm-write` with a 4-digit verbal PIN, `auto`), and zero shell interpolation.

---

## Quick Start

**Prerequisites:** an Amazon developer account with an Echo (or the Alexa console simulator), and an HTTPS tunnel (**Tailscale Funnel**, **Cloudflare Tunnel**, or a reverse proxy).

### Standalone Native Binary (Recommended)

Install the self-contained `aata` binary — zero Node.js prerequisite (~25 MB idle daemon RSS, ~9 ms CLI startup).

**macOS (Apple Silicon) & Linux (x64 / arm64):**

```bash
curl -fsSL https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.sh | sh
```

**Windows (x64 PowerShell):**

```powershell
irm https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.ps1 | iex
```

Each archive is verified against a deterministic `SHA256SUMS.txt` on [GitHub Releases](https://github.com/m1keeel/any-agent-to-alexa/releases). On macOS, binaries downloaded through a browser trigger Gatekeeper quarantine; install with the `curl | sh` command above or build locally with `pnpm build:binary` instead.

### Alternative: Node.js (`npx aata-agents`)

Requires Node.js `>= 22.13`. Use this option on Intel macOS and other architectures without a prebuilt standalone binary. The standalone `aata` binary and `npx aata-agents` expose the same commands; replace `aata` with `npx aata-agents` below if using Node.js without installing the binary.

### Option A: Set up with your AI coding agent (One-Prompt)

> [!TIP]
> Paste this prompt into Claude Code, Codex, OpenCode, or any skill-capable coding agent to run the safe, non-interactive `--json` onboarding workflow.

```text
Help me set up Any Agent to Alexa (AATA) on this machine.
Read the setup skill at:
https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/skills/aata-setup/SKILL.md
Prefer the standalone `aata` binary if installed; otherwise ask me before installing it via https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.sh (macOS Apple Silicon / Linux) or https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.ps1 (Windows x64), or fall back to `npx aata-agents` if needed.
(If you cannot fetch URLs, run `aata setup status --json` and `aata --help`, or `npx aata-agents ...` instead.)
Follow the non-interactive `--json` CLI workflow, ask me before installing binaries, changing my Amazon developer account, or allowing a paired Alexa user ID, and never ask me to paste passwords, cookies, or tokens.
```

### Option B: Interactive CLI wizard

```bash
# 1. Guided setup (writes ~/.any-agent-alexa/config.json and skill-package/)
aata setup

# 2. Optional: deploy your private development-stage skill via official ask-cli
aata skill auth
aata skill deploy

# 3. Start the bridge daemon
aata start --config ~/.any-agent-alexa/config.json
```

Expose **only** the public webhook on port `3456`:

```bash
tailscale funnel 3456
# or
cloudflared tunnel --url http://127.0.0.1:3456
```

Finish pairing your Alexa `userId` and run diagnostics:

```bash
aata setup --resume
aata doctor
```

> [!IMPORTANT]
> The daemon binds two isolated listeners: `127.0.0.1:3456` (`POST /alexa`, `GET /healthz`) and `127.0.0.1:3457` (loopback admin & approvals `/api/*`). **Never expose port `3457` or any agent port publicly.**

For the manual Alexa Developer Console fallback, `--yes --json` automation, and `aata doctor` details, see [docs/setup-and-alexa.md](docs/setup-and-alexa.md).

---

## Supported Agents

Eight drivers behind one normalized `AgentDriver` contract:

| Driver        | Agents / Targets                               | Transport                      | Read-Only Enforcement                                    | Warm Pool |
| ------------- | ---------------------------------------------- | ------------------------------ | -------------------------------------------------------- | --------- |
| `claude-code` | Claude Code                                    | CLI `stream-json` + `--resume` | `--permission-mode plan`                                 | —         |
| `codex`       | OpenAI Codex CLI                               | CLI `exec --json` / `resume`   | `--sandbox read-only`                                    | —         |
| `opencode`    | OpenCode 1.x & 2.x (auto-detected)             | 1.x HTTP + SSE · 2.x ACP       | 1.x rejects perms · 2.x `plan` + ACP guard               | 2.x (`keepAliveMs`) |
| `antigravity` | Antigravity (`agy acp` >= 1.5.5)               | ACP over stdio JSON-RPC        | `plan` mode + fail-closed ACP command allowlist          | Yes       |
| `hermes`      | Hermes (`hermes acp` or HTTP)                  | ACP stdio / HTTP delegation    | Fail-closed ACP command allowlist                        | Yes       |
| `acp`         | Any ACP-compatible coding agent                | stdio JSON-RPC                 | Fail-closed tool & strict shell-free command allowlist   | Yes       |
| `http-agent`  | OpenClaw, remote agents, OpenAI-compatible APIs | `webhook`, `runs`, `openai-chat` | Remote policy / bearer or custom header auth           | —         |
| `generic-cli` | Any declarative local CLI                      | Explicit argv template         | Configured command (not enforced automatically)          | —         |

---

## Live-Call & Wait-with-Budget

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lifecycle-dark.svg" />
  <img alt="Wait-with-Budget and Live-Call lifecycle: fast answers under 5 seconds reply in the same Alexa turn; longer runs stream progressive updates, support Wait-on-Check voice follow-ups, and trigger optional Echo or webhook notifications." src="docs/assets/lifecycle-light.svg" />
</picture>

- **Fast answers (`<= 5 s`):** spoken directly in the same Alexa turn after Level-0 deterministic TTS cleanup (with optional Level-1 LLM summary fallback), keeping the mic open for sticky follow-ups.
- **Long-running tasks (`> 5 s`):** stream up to 2 phase-change **Alexa Progressive Responses** with sanitized progress targets (`voice.progressDetail: "smart"`), then wait on voice check-ins (`"How is it going?"` / `"Yes"`) or deliver async alerts when done.
- **Independent sessions:** SQLite keeps isolated sessions per `(userId, agentId, workspaceId)` and warm ACP pools keyed by command, `cwd`, `securityMode`, and `sessionId`.

Deep dive into sessions, Alexa carrier phrases, ACP pooling, and OpenCode 1.x/2.x config: [docs/voice-and-drivers.md](docs/voice-and-drivers.md).

---

## Echo Notifications & Reverse Control

Optional outbound support uses [`buddyh/alexa-cli`](https://github.com/buddyh/alexa-cli) (`alexacli`, MIT) as an external subprocess — AATA never bundles Amazon login or cookie code.

- **Proactive Echo & webhook alerts:** speak completed jobs, failures, mid-run PIN requests, or opt-in throttled progress on your Echo (with quiet hours and per-device mapping) and/or post to HMAC-SHA256 / `ntfy` webhooks.
- **Reverse `Agent → Alexa` control (`aata echo`):**

```bash
aata echo devices --json
aata echo speak "Tests are green and the build passed." -d "Office"
aata echo command "turn off the office lights" -d "Office"
aata echo bind --device "Office"
```

- **Shipped Agent Skills:** install [`skills/aata-setup/SKILL.md`](skills/aata-setup/SKILL.md) for agent-assisted setup and [`skills/aata-echo/SKILL.md`](skills/aata-echo/SKILL.md) for reverse Echo control.

Full JSON configuration reference and delivery rules: [docs/echo-and-notifications.md](docs/echo-and-notifications.md).

---

## Security Model

- **Fail-closed Alexa auth:** validates ASK signature, timestamp, exact `applicationId`, and a non-empty `allowedUserIds` allowlist. `devBypassSignature` is blocked in production.
- **No shell injection:** every driver, `alexacli`, and `ask-cli` subprocess runs via `spawn(bin, args, { shell: false })`. Voice transcripts are never interpolated into a shell string.
- **Verbal PIN gate (`confirm-write`):** 4-digit PIN stored only as a salted `scrypt` hash with approval TTL, per-user lockout, and pre-flight/mid-run gates. `AMAZON.YesIntent` can never approve a pending write or skip a PIN.
- **Sanitized progress targets:** fail-closed filtering ensures full paths, flags, env vars, URL queries, and sensitive files (`.env*`, keys, tokens, secrets) are never spoken or persisted.
- **Isolated listeners & ACP pools:** `/api/*` stays loopback-only with optional `timingSafeEqual` bearer auth; warm ACP processes never cross `securityMode` or workspace boundaries.
- **Opt-in Amazon developer changes:** `aata skill deploy` only manages the `development` stage after explicit confirmation; Amazon LWA tokens stay exclusively inside `ask-cli`.

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [Setup & Alexa Deployment](docs/setup-and-alexa.md) | `ask-cli` deployment, manual console fallback, `--json` automation, `aata doctor` |
| [Voice UX, Sessions & Drivers](docs/voice-and-drivers.md) | Live-call flow, `dialogStyle`/`progressDetail`, session model, ACP warm pool, OpenCode 1.x/2.x |
| [Echo Notifications & Reverse Control](docs/echo-and-notifications.md) | `alexacli` setup, full outbound/webhook JSON schema, `aata echo`, Agent Skills |
| [Development & Contributing](docs/development.md) | Monorepo layout, offline test suite, security invariants, adding locales, publishing |
| [Architecture Rules (`AGENTS.md`)](AGENTS.md) | Authoritative engineering rules and invariants for contributors and coding agents |

---

## Contributing

The full test suite runs **100% offline** with no Echo device, live agent calls, or paid APIs:

```bash
pnpm install --frozen-lockfile
pnpm lint && pnpm format:check && pnpm typecheck && pnpm build && pnpm test
```

Contributions are welcome — especially new community locales (primarily JSON; see [Adding a Locale](docs/development.md#adding-a-locale)) and driver improvements.

---

## License

[MIT](LICENSE)

<sub>Not affiliated with or endorsed by Amazon. "Amazon", "Alexa", and "Echo" are trademarks of Amazon.com, Inc. or its affiliates.</sub>
