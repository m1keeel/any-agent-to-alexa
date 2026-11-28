# Any Agent to Alexa (`any-agent-to-alexa`)

Open-source, self-hosted **voice-to-agent bridge** that connects AI coding & assistant agents — **Claude Code**, **Codex**, **OpenCode**, **Hermes**, **OpenClaw**, and any **ACP / CLI / HTTP** agent — to **Amazon Alexa / Echo** devices.

> **Status:** Architecture & specification phase (pre-code). See [AGENTS.md](./AGENTS.md) for the complete technical specification and [alexa-agentes-guia.md](./alexa-agentes-guia.md) for the initial research notes.

---

## What It Does

Talk to your local or remote AI agents naturally through any Echo device:

> *"Alexa, dile a Claude que cuáles son las PRs abiertas de mi repositorio backend."*  
> *"Alexa, pregunta a Codex cómo van los tests."*  
> *"Alexa, dile a Hermes que resuma mis pendientes de hoy."*

### Core Capabilities (Planned)

- **Multi-Agent by Design (Orca-inspired Core):** Normalized driver architecture inspired by [`stablyai/orca`](https://github.com/stablyai/orca), supporting **ACP (Agent Client Protocol)**, native headless drivers (`claude-code`, `codex`, `opencode`, `hermes`), and a declarative `generic-cli` driver.
- **Local + Remote Agents:** Run local CLI agents (`claude`, `codex`) on your laptop while routing to remote server agents (`hermes`, `openclaw`, remote `opencode`) over HTTPS/Tailscale from the same Bridge.
- **No AWS Lambda Required (MVP):** The Bridge Daemon serves the Alexa Skill HTTPS endpoint directly with full cryptographic request signature verification, `applicationId` validation, and `userId` allowlisting.
- **Wait-with-Budget Async Execution:** Handles Alexa's ~8-second response limit gracefully. Fast responses (< ~5 s) are spoken in the same turn; longer tasks continue in the background with live tool-level progress (`"cómo va"`), final summary retrieval, and optional outbound notifications (Telegram / ntfy).
- **Voice-First Output (`VoiceFormatter`):** Keeps full markdown, code, and diffs for text channels while speaking concise 1–3 sentence TTS-friendly summaries.
- **Per-Agent / Per-Project Security & Verbal PIN:** Configure `read-only`, `confirm-write` (verbal PIN / passphrase or external approval), or `auto` per agent and workspace.

---

## Architecture Overview

```text
┌───────────────────────────┐        HTTPS (Signed ASK)        ┌─────────────────────────────────────┐
│   Amazon Echo / Alexa     │ ───────────────────────────────▶ │        Bridge Daemon (Node/TS)      │
│   Custom Skill (no Lambda)│ ◀─────────────────────────────── │  • ASK signature & userId verifier  │
└───────────────────────────┘     Wait-with-Budget (~5 s)      │  • Router (agent × workspace alias) │
                                                               │  • Policy & verbal PIN gate         │
┌───────────────────────────┐     Outbound Notifications       │  • Async Job Queue (SQLite)         │
│ Telegram / ntfy (optional)│ ◀─────────────────────────────── │  • VoiceFormatter (TTS summarizer)  │
└───────────────────────────┘                                  └──────────────────┬──────────────────┘
                                                                                  │
                 ┌────────────────────────┬───────────────────────┬───────────────┴──────────┐
                 ▼                        ▼                       ▼                          ▼
        ┌─────────────────┐      ┌─────────────────┐     ┌─────────────────┐       ┌──────────────────┐
        │   ACP Driver    │      │  Claude / Codex │     │ OpenCode Driver │       │ Hermes / HTTP /  │
        │  (stdio JSON)   │      │  (headless CLI) │     │  (HTTP + SSE)   │       │  Generic CLI     │
        └─────────────────┘      └─────────────────┘     └─────────────────┘       └──────────────────┘
```

### How the Multi-Agent Core Adapts Orca's Model

[`stablyai/orca`](https://github.com/stablyai/orca) connects fleets of coding agents by separating a **headless background daemon** from **protocol-level `SessionAdapter`s** (ACP over stdio + dedicated structured CLI/RPC drivers + fallback). We adopt that exact separation, tailored for **voice**:

- **Headless Bridge Daemon** (analogous to Orca's daemon): owns agent processes, session IDs, job state, and security gates across short-lived Alexa turns.
- **Protocol-First Drivers:**
  1. `acp` — Agent Client Protocol over `stdio` for instant compatibility with ACP-capable agents.
  2. Native structured drivers (`claude-code`, `codex`, `opencode`, `hermes`) so users don't need extra wrappers.
  3. `generic-cli` — declarative command templates (replacing Orca's raw `node-pty` TUI layer, because Alexa requires TTS-clean text rather than ANSI terminal streams).

---

## Proposed Repository Structure

```text
any-agent-to-alexa/
├── packages/
│   ├── core/            # Router (agent × project), JobManager, SQLite store, Policy/PIN, VoiceFormatter
│   ├── drivers/         # AgentDriver implementations: acp, claude-code, codex, opencode, hermes, generic-cli
│   ├── alexa-skill/     # ASK handler, signature verification, interaction models (ES/EN), skill-package/
│   ├── bridge-server/   # Fastify/Hono HTTP server (Alexa endpoint, status/health API, SSE)
│   └── cli/             # User CLI: init, start, doctor, pair
├── docs/                # Setup guides (Alexa Developer Console, Cloudflare Tunnel, Tailscale, Docker)
├── examples/            # Sample configs (local dev, remote Hermes/OpenClaw VPS, multi-agent)
├── alexa-agentes-guia.md
├── AGENTS.md
└── README.md
```

---

## Tech Stack

- **Runtime:** Node.js 22+ / TypeScript (strict ESM)
- **Server & Validation:** Fastify (or Hono) + Zod
- **Alexa Integration:** `ask-sdk-core` + Alexa request signature/timestamp verifier
- **Agent SDKs & Protocols:** ACP (stdio JSON-RPC), `@opencode-ai/sdk`, `@modelcontextprotocol/sdk` (for v2/v3 MCP), native CLI JSON streams
- **Persistence:** SQLite (`better-sqlite3` or Node built-in `node:sqlite`)
- **Deployment:** `npx` / global npm CLI for local machines + Docker Compose for VPS deployments

---

## Roadmap

### Phase 1 — MVP Core (`User → Alexa → Agent → Alexa`)
- Monorepo setup (`core`, `drivers`, `alexa-skill`, `bridge-server`, `cli`).
- Direct HTTPS Alexa endpoint in Bridge (signature verification, `applicationId` check, `userId` allowlist).
- `Wait-with-Budget` (5 s sync window + async job fallback) + `StatusIntent` / `ResultIntent` / `CancelIntent`.
- Router with configurable agent & workspace aliases + active session context.
- Initial drivers: `claude-code`, `opencode`, `acp`, and `generic-cli`.
- Deterministic `VoiceFormatter` (prompt hint + markdown/code stripping for TTS).
- `skill-package/` templates (ES/EN) + `init` & `doctor` CLI commands.

### Phase 2 — Full Multi-Agent & Verbal Security
- Native `codex` (`codex exec --json`) and `hermes` / `http-agent` drivers.
- Per-agent & per-project security modes (`read-only`, `confirm-write`, `auto`) with **verbal PIN / confirmation gate** for write actions.
- Live tool-level progress narration for `StatusIntent` (e.g., *"Codex is running tests..."*).
- Optional LLM-backed `VoiceFormatter` for summarizing long outputs.

### Phase 3 — Outbound Notifications & Bidirectional Mode
- Outbound notifications (Telegram / ntfy) when background tasks finish or need approval.
- **Reverse direction (`Agent → Alexa`) via `alexa-mcp`:** expose Echo TTS announcements, voice commands, and routines (inspired by `buddyh/alexa-cli`) as an MCP server usable from Claude Code, Codex, OpenCode, Hermes, and Antigravity.

### Phase 4 — Optional Universal Alexa Skill
- WebSocket Relay + OAuth 2.0 Account Linking so non-technical users can enable a single public Alexa Skill without setting up their own Alexa Developer Console skill.

---

## References

- [AGENTS.md](./AGENTS.md) — Architectural specification and developer/agent guidelines.
- [alexa-agentes-guia.md](./alexa-agentes-guia.md) — Initial research notes, related repositories, and Alexa limits.
- [`stablyai/orca`](https://github.com/stablyai/orca) — Multi-agent orchestration & `SessionAdapter`/ACP architecture reference.
