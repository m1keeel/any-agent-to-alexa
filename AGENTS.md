# AGENTS.md — `any-agent-to-alexa` Specification & Context

This document defines the architecture, locked-in design decisions, interfaces, and engineering conventions for **`any-agent-to-alexa`**. Any coding agent (Claude Code, Codex, OpenCode, Hermes, Antigravity, etc.) working on this repository should treat this file as the primary architectural source of truth.

> **Current Repository State:** **Phase 1 (MVP), Phase 2, and the post-Phase-2 gaps are implemented and verified end-to-end** in `packages/` with a real Alexa skill (signature/`applicationId`/`userId` verification, Wait-with-Budget, SQLite job/session persistence, OpenCode 1.x HTTP + 2.x ACP auto-detection, hierarchical BCP-47 voice catalogs, dual verbal PIN gates, and live progress narration). Issues [#2](https://github.com/Migueaali12/any-agent-to-alexa/issues/2), [#3](https://github.com/Migueaali12/any-agent-to-alexa/issues/3), [#4](https://github.com/Migueaali12/any-agent-to-alexa/issues/4), [#10](https://github.com/Migueaali12/any-agent-to-alexa/issues/10)–[#15](https://github.com/Migueaali12/any-agent-to-alexa/issues/15), [#17](https://github.com/Migueaali12/any-agent-to-alexa/issues/17), [#18](https://github.com/Migueaali12/any-agent-to-alexa/issues/18), and [#20](https://github.com/Migueaali12/any-agent-to-alexa/issues/20)–[#23](https://github.com/Migueaali12/any-agent-to-alexa/issues/23) are closed. The replay-isolation and read-only workspace work from #17/#18 landed in PR [#19](https://github.com/Migueaali12/any-agent-to-alexa/pull/19). The **AATA CLI refactor** is implemented and covered by the offline suite; the manual first-run Echo checklist in [docs/SPEC-aata-cli.md](./docs/SPEC-aata-cli.md) remains the final acceptance step. [alexa-agentes-guia.md](./alexa-agentes-guia.md) holds the initial background research (in Spanish); this file, [README.md](./README.md), [docs/SPEC-phase1.md](./docs/SPEC-phase1.md), [docs/SPEC-phase2.md](./docs/SPEC-phase2.md), [docs/SPEC-phase2-gaps.md](./docs/SPEC-phase2-gaps.md), [docs/SPEC-issues-17-18.md](./docs/SPEC-issues-17-18.md), and [docs/SPEC-aata-cli.md](./docs/SPEC-aata-cli.md) hold the architecture and current status.

---

## 1. Project Mission & Scope

Build an **open-source, self-hosted bridge** that connects any AI agent (local CLI or remote server) to **Amazon Alexa / Echo** devices.

- **Primary Flow (Phase 1–2):** `User (voice) → Alexa Echo → Custom Alexa Skill → Bridge Daemon → Agent Driver → VoiceFormatter → Alexa (voice)`.
  - Example: *"Alexa, dile a Claude que cuáles son las PRs abiertas de mi repositorio backend."*
- **Secondary / Reverse Flow (Phase 3):** `Agent → alexa-mcp (MCP Server) → Echo devices` (e.g., asking an agent inside a coding session to announce something or trigger music/routines on an Echo, leveraging patterns like `buddyh/alexa-cli`).
- **Future Distribution Flow (Phase 4):** Optional centralized WebSocket Relay + OAuth 2.0 Account Linking for a universal published Alexa Skill.

---

## 2. Locked-In Architectural Decisions

Do not revisit or contradict these baseline decisions without explicit user confirmation:

1. **Distribution Model:** Open-source, self-hosted first (`npx` / global npm CLI for local laptops + Docker for remote VPS such as Hermes/OpenClaw hosts).
2. **Alexa Entry Without AWS Lambda (MVP):** The Bridge Daemon itself exposes the Alexa Skill HTTPS endpoint (behind Cloudflare Tunnel, Tailscale Funnel, or a VPS reverse proxy). Users import/deploy the provided `skill-package/` in the Alexa Developer Console (dev mode works on all Echo devices in the user's account without publishing).
   - Alexa communication MUST remain decoupled from core orchestration so a future Relay + OAuth Universal Skill can plug into the same Core contract.
3. **Stack:** **TypeScript / Node.js (22+)**, strict ESM, monorepo structure.
   - Chosen to unify `ask-sdk-core` (Alexa signature verification & handlers), `@opencode-ai/sdk`, `@modelcontextprotocol/sdk`, child-process stream management, and single-command `npx` + Docker packaging.
4. **Local + Remote Agent Topology:** The Bridge acts as a **router across both local subprocesses and remote APIs**. A single Bridge instance may run `claude-code` / `codex` locally while forwarding to a remote `hermes` / `openclaw` / `opencode` server over HTTPS or Tailscale.
5. **Security & Permissions Policy:**
   - **Transport & Identity Security (Always On):** Verify Alexa cryptographic signatures & timestamps (`ask-sdk` verifier), validate `applicationId`, and enforce a strict `allowedUserIds` allowlist. Never expose agent ports directly to the public internet.
   - **Execution Policy (Configurable per Agent & Project from Day 1):** Each agent/workspace target declares a mode: `read-only` | `confirm-write` | `auto`. Write-capable targets use a **verbal confirmation / PIN gate** (and optional out-of-band approval in Phase 3).

---

## 3. Core Architecture (Adapted from `stablyai/orca`)

Our multi-agent core is directly inspired by [`stablyai/orca`](https://github.com/stablyai/orca)'s TypeScript architecture, adapted for **headless voice orchestration**:

| `stablyai/orca` Concept | What We Adopt | What We Adapt / Omit |
|---|---|---|
| **Headless Daemon (`orca serve`)** | A long-lived **Bridge Daemon** owns processes, job states, SQLite persistence, and session IDs across short-lived client turns. | Alexa is the primary client surface (plus HTTP status/health), rather than Electron/mobile UIs. |
| **`SessionAdapter` / `AgentAdapter`** | Protocol-agnostic driver interface translating disparate agent outputs into structured turns, tool-progress events, approvals, and errors. | Events are tuned for **voice latency & TTS summarization**, not UI chat bubbles or diff viewers. |
| **First-Class `ACP` (`AcpSession`)** | Native **Agent Client Protocol** driver over `stdio` (`initialize`, `session/new`, turn streaming, permission requests). Gives instant multi-agent support. | Exposed through the same `AgentDriver` contract as native drivers. |
| **Dedicated Native Drivers** | Direct structured integrations (`claude-code` `stream-json`, `codex` JSONL, `opencode` HTTP+SSE / ACP, `hermes` ACP/HTTP, `http-agent` webhook/runs/OpenAI-chat) so zero extra wrappers are required. | Keep drivers focused on headless execution + resume + cancel + permission flags. |
| **Fallback (`node-pty`)** | Concept of a universal fallback for unsupported CLIs. | **Omit `node-pty`/xterm/Electron/worktree UI.** Replace with `generic-cli` (clean stdout/JSON subprocesses) because voice TTS cannot read raw ANSI TUI escapes. |

---

## 4. Layered System Design & Package Boundaries

```text
packages/
├── core/            # Zero dependencies on alexa-skill or concrete drivers
├── drivers/         # Depends only on @any-agent-alexa/core (types/contracts)
├── alexa-skill/     # Alexa Skill handlers, signature verification, interaction models
├── bridge-server/   # Fastify/Hono HTTP server wiring core + drivers + alexa-skill
└── cli/             # CLI entrypoint (`aata setup`, `start`, `doctor`, typed config commands)
```

### Dependency Rules (Strict DAG)
- `core` MUST NOT import from `drivers`, `alexa-skill`, or `bridge-server`.
- `drivers` MUST only depend on interfaces/types from `core` and agent-specific SDKs.
- `alexa-skill` MUST translate Alexa `RequestEnvelope` → normalized `BridgeRequest` → Alexa `ResponseEnvelope`, without containing agent-specific logic.

### Layer Responsibilities

1. **Alexa Surface (`packages/alexa-skill`)**
   - Intents:
     - `AskAgentIntent`: a single `AMAZON.SearchQuery` `{query}` slot; the gateway parses an optional leading agent name and sends only the clean prompt to the driver.
     - `SwitchContextIntent`: a single `AMAZON.SearchQuery` `{target}` slot with optional agent/workspace qualifiers (e.g., *"cambia a Claude"*, *"usa el proyecto backend"*, *"Claude en backend"*).
     - `ConfirmPinIntent`: *"confirmo con pin {pin}"* / verbal PIN for `confirm-write` pre-flight and mid-run approvals.
     - `StatusIntent`: *"cómo va"*, *"cuál es el estado"*.
     - `ResultIntent`: *"léeme el resultado"*.
     - `CancelIntent`: *"cancela la tarea"*.
     - Standard built-ins: `AMAZON.HelpIntent`, `AMAZON.StopIntent`, `AMAZON.CancelIntent`, `AMAZON.FallbackIntent`.
   - Includes `skill-package/` templates for `es-ES`, `es-MX`, `es-US`, and `en-US` for `ask-cli` or manual import.

2. **Bridge Core (`packages/core`)**
   - **Router (`AgentWorkspaceResolver`):**
     - Resolves spoken agent names & repo names using user-configured aliases + fuzzy matching (voice STT often mangles *"Hermes"*, *"Codex"*, *"OpenCode"*, repo slugs).
     - Tracks active context per Alexa user (`activeAgentId`, `activeWorkspaceId`, `lastSessionId`) for follow-up questions.
   - **JobManager & Wait-with-Budget (`~5–5.5 s` budget):**
     - Alexa enforces a hard ~8 s response timeout.
     - On `ask`, starts the driver run immediately and races completion against a configurable sync budget (default `5000 ms`, optionally emitting Alexa `ProgressiveResponse` after ~1 s — noting Progressive Response does **not** extend the 8 s HTTP timeout).
     - If completed within budget → returns spoken answer in the same turn.
     - If still running → returns immediate acknowledgement (*"Claude está revisándolo. Pregúntame cómo va en un momento."*) and continues streaming in background.
   - **SQLite Store:** persists `jobs`, `sessions` (mapping `(userId, agentId, workspaceId)` → `externalSessionId`), `pendingApprovals`, and audit logs.
   - **PolicyEngine & PIN Gate:**
     - Enforces `read-only` / `confirm-write` / `auto` per `(agent, workspace)`.
     - Handles `needs_approval` events or pre-flight write classification via time-limited verbal PIN challenge (hashed PIN in config, max retry lockout).
   - **VoiceFormatter:**
     - **Level 0 (Default, zero external API):** injects concise-speech prompt instructions when invoked from Alexa and strips markdown, code blocks, long URLs, and raw file paths for clean TTS.
     - **Level 1 (Optional):** pluggable fast LLM summarizer for compressing verbose multi-paragraph agent outputs into 1–3 spoken sentences while retaining full text for logs/notifications.

---

## 5. Driver Contract (`AgentDriver`)

All drivers in `packages/drivers` must implement the normalized interface defined in `packages/core`:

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

export interface AgentDriver {
  readonly kind: string;
  readonly capabilities: AgentCapabilities;
  healthcheck(config: Record<string, unknown>): Promise<{ ok: boolean; detail?: string }>;
  startRun(
    input: RunInput,
    config: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void
  ): Promise<RunHandle>;
}
```

### Target Drivers & Protocol Notes

- **`acp` (Phase 1):** Spawns any ACP-compliant binary over `stdio`, performs `initialize` + `session/new` (or resume), maps tool-call/message notifications to `progress` / `completed`, and bridges permission elicitation to `needs_approval`.
- **`claude-code` (Phase 1):** Spawns `claude -p <prompt> --output-format stream-json --verbose` (plus `--resume <id>` when continuing, `--permission-mode plan` when `read-only`). Parses NDJSON events into `session_bound`, `progress` (tool use), `completed`, `error`.
- **`opencode` (Phase 1/2):** Detects 1.x vs 2.x. 1.x connects to local or remote `opencode serve` via HTTP + SSE, creates/reuses a session, and subscribes to `session.idle` / `session.error` / `message.part.updated` / `permission.updated`. 2.x delegates to the ACP driver via `opencode acp`.
- **`generic-cli` (Phase 1):** Declarative command + arg template for arbitrary local CLI agents. **Security rule:** ALWAYS spawn with explicit argument arrays (`child_process.spawn(bin, args, { shell: false })`); NEVER interpolate voice transcripts into a shell string.
- **`codex` (Phase 2):** Spawns `codex exec --json` / `codex exec resume` (with `--sandbox read-only` vs `workspace-write`), parsing JSONL thread/turn/item events.
- **`hermes` (Phase 2):** Spawns `hermes acp` (`>= 0.23.0`, checked via `hermes acp --version` and searching `~/.local/bin/hermes` / `$HERMES_HOME/bin/hermes`), normalizing `<tool>: <preview>` titles and unconfigured-provider errors (`HERMES_NO_PROVIDER`), with optional HTTP transport delegation.
- **`http-agent` (Phase 2):** Universal HTTP client for remote agents (OpenClaw, remote Hermes gateways, custom webhooks) supporting `"webhook"`, async `"runs"` (`/v1/runs` polling + cancel), and `"openai-chat"` (`/v1/chat/completions`) modes with Bearer/custom header auth.

---

## 6. Engineering & Security Guardrails

1. **No Shell Injection:** Voice transcripts are untrusted user-audio inputs (and may also trigger prompt injection from external files). Never pass `prompt` through `sh -c` or `shell: true`.
2. **Fail-Closed Auth:** If `ALEXA_APP_ID` or `ALLOWED_ALEXA_USER_IDS` is missing/empty in production mode, refuse requests rather than defaulting to allow-all. Always run Alexa certificate/signature/timestamp validation on the `/alexa` webhook.
3. **Never Expose Agents Directly:** Only the Bridge endpoint sits behind Cloudflare Tunnel / Tailscale Funnel / reverse proxy.
4. **Testability Without Hardware:** Every package must be unit/integration tested using Alexa JSON request envelope fixtures, fake/mocked `AgentDriver` streams, and subprocess fixtures — no physical Echo device or live paid API calls required in CI.
5. **Strict YAGNI per Phase:** Do not build Phase 3 (`alexa-mcp`, Telegram) or Phase 4 (WebSocket Relay + OAuth) inside earlier-phase PRs; only preserve clean interfaces so they fit naturally later.

---

## 7. Phased Delivery Plan

- **Phase 1 (MVP) — implemented:** Monorepo scaffold, `core` (Router, JobManager, Wait-with-Budget, SQLite, Level-0 `VoiceFormatter`, BCP-47 voice locale catalogs), `drivers` (`acp`, `claude-code`, `opencode` 1.x/2.x, `generic-cli`), `alexa-skill` (direct HTTPS endpoint + `skill-package/`), `bridge-server`, `cli` (now `aata setup`, `start`, `doctor` plus typed config commands).
  - **Verified E2E:** build/typecheck/full offline suite, local synthetic Alexa request, real Alexa skill through Tailscale Funnel, `403` fail-closed allowlist then successful launch, Wait-with-Budget pending + `ResultIntent`, OpenCode 1.x HTTP & 2.x ACP auto-detection, buildable interaction models ([#2](https://github.com/Migueaali12/any-agent-to-alexa/issues/2), [#3](https://github.com/Migueaali12/any-agent-to-alexa/issues/3), [#4](https://github.com/Migueaali12/any-agent-to-alexa/issues/4) all resolved).
- **Phase 2 — implemented in [`docs/SPEC-phase2.md`](./docs/SPEC-phase2.md):** `codex`, `hermes` (`hermes acp` + optional HTTP), and `http-agent` (webhook / `/v1/runs` / OpenAI-compatible OpenClaw) drivers; dual verbal PIN confirmation gate (pre-flight + mid-run `confirm-write` with `scrypt` hash and lockout) + loopback `/api/approvals` + `aata security pin`; live tool-progress narration (localized tool categories/steps in `StatusIntent` + best-effort Alexa Progressive Response `VoicePlayer.Speak`); optional Level-1 LLM `VoiceFormatter` with strict timeout fallback to Level 0.
- **Phase 2 gaps — implemented in [`docs/SPEC-phase2-gaps.md`](./docs/SPEC-phase2-gaps.md) (PR [#16](https://github.com/Migueaali12/any-agent-to-alexa/pull/16)):** first-class `es-US`, single `target` `AMAZON.SearchQuery` for `SwitchContextIntent`, OpenCode 2.4.x ACP tool-progress extraction, contextual `LaunchRequest`, fail-closed `read-only` ACP guard with `doctor` warning, and strict 4-digit PINs.
- **Post-Phase-2 fixes — implemented in [`docs/SPEC-issues-17-18.md`](./docs/SPEC-issues-17-18.md) (PR [#19](https://github.com/Migueaali12/any-agent-to-alexa/pull/19)):** #18 ACP `session/load` replay isolation before the new prompt, and #17 workspace-aware `READ_ONLY_WRITE_DENIED` speech with a deterministic writable-workspace suggestion.
- **AATA CLI refactor — implemented in [`docs/SPEC-aata-cli.md`](./docs/SPEC-aata-cli.md):** public `aata-agents` package with `aata`/`aata-agents` bins; English-only `aata setup` / `aata setup --resume`; typed `agents`, `workspaces`, `locales`, `security`, `invocation`, and `config` commands; reviewed plans, backups, SHA-256 conflict detection, secret redaction, safe atomic writes, generated `skill-package` projection, and fail-closed pairing. AATA writes local files only and never changes the user's Amazon account; configuration changes require restarting `aata start`.
- **Phase 3:** Outbound notifications (Telegram / ntfy) + `alexa-mcp` server for reverse `Agent → Alexa` control.
- **Phase 4:** Optional Relay server + OAuth 2.0 Account Linking for a universal published Alexa Skill.
