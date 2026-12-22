# AGENTS.md — Architecture Rules and Engineering Conventions

This document is the living specification and rulebook for coding agents working on
**`any-agent-to-alexa`**. Treat it as the architectural source of truth. User-facing
setup, usage, and security documentation lives in [README.md](./README.md).

---

## 1. Project Mission & Current Scope

Build an open-source, self-hosted bridge between AI coding/assistant agents and
Amazon Alexa / Echo devices.

```text
User (voice) → Alexa Echo → Custom Alexa Skill → Bridge Daemon
             → Agent Driver → VoiceFormatter → Alexa (voice)
```

The bridge routes each spoken request to a local subprocess or a remote agent API,
persists jobs and sessions in SQLite, and returns either a spoken answer or a
pending acknowledgement that can be followed up with status and result intents.

Current scope includes the bridge daemon, eight drivers, the Alexa skill package,
automated development-stage Alexa skill deployment through the official ASK CLI
v2 (`aata skill`), the `aata-agents` CLI, four Alexa locales, a four-digit verbal
PIN gate for `confirm-write`, live progress narration, Echo-first outbound
notifications through `alexacli`, generic signed webhooks, and reverse
`Agent → Alexa` control through `aata echo` plus the shipped `skills/aata-echo`
Agent Skill.

Remaining later phases:

- **Phase 4 remainder:** optional centralized WebSocket Relay and OAuth 2.0
  account linking for a universal published Alexa skill, plus an optional
  `alexa-mcp` wrapper.

---

## 2. Locked-In Architectural Decisions

Do not revisit or contradict these decisions without explicit user confirmation.

1. **Distribution:** self-hosted first, through the public `aata-agents` package
   with the `aata` executable (`npx aata-agents ...`). Docker packaging is planned.
2. **Alexa entry without AWS Lambda:** the Bridge Daemon exposes the Alexa Skill
   HTTPS endpoint itself (behind Cloudflare Tunnel, Tailscale Funnel, or a VPS
   reverse proxy). Users import the provided `skill-package/` into the Alexa
   Developer Console. Alexa communication stays decoupled from core orchestration
   so a future Relay + OAuth skill can plug into the same contract.
3. **Stack:** TypeScript / Node.js 22.13+ with strict ESM, organized as a pnpm
   workspace monorepo built with `tsc -b` and tested with Vitest.
4. **Topology:** one Bridge instance can run local subprocess agents and forward
   to remote agents over HTTPS or Tailscale. Agent ports are never exposed
   publicly.
5. **Security:** transport and identity security is always on (ASK signature and
   timestamp verification, exact `applicationId`, strict `allowedUserIds`
   allowlist). Execution policy is configurable per `(agent, workspace)`:
   `read-only`, `confirm-write`, or `auto`.
6. **Amazon account changes:** AATA modifies a user's Amazon developer account
   only on explicit opt-in with confirmation via `ask-cli` (`aata skill deploy`
   or the opt-in prompt during `aata setup`). Non-interactive `--yes` mode in
   `aata setup` never installs binaries, launches browser authentication, or
   calls SMAPI unless `--deploy-skill` is explicitly passed. The manual console
   workflow remains supported as a fallback. Only the `development` stage is
   managed: no skill deletion, Store submission, or `live`-stage changes.

---

## 3. Package Architecture & Dependency DAG

```text
packages/
├── core/            # contracts, config, SQLite, router, policy, jobs, voice
├── drivers/         # acp, antigravity, claude-code, codex, hermes, opencode, http-agent, generic-cli
├── alexa-skill/     # verifier, handlers, progressive responses, skill-package, publisher
├── bridge-server/   # Fastify public webhook + loopback admin/approvals API
└── cli/             # `aata-agents` package and `aata` executable
```

Strict dependency DAG:

```text
cli ──▶ bridge-server ──▶ alexa-skill ──▶ core
                     ├──▶ drivers     ──▶ core
```

- `core` must not import from `drivers`, `alexa-skill`, `bridge-server`, or `cli`.
- `drivers` depends only on `core` interfaces/types and agent-specific SDKs.
- `alexa-skill` depends only on `core` and ASK SDK packages, and contains no
  agent-specific logic.
- `bridge-server` wires `core`, `drivers`, and `alexa-skill` together.
- `cli` depends on the workspace packages but no lower package may import it.

Layer responsibilities:

- **`core`:** `AgentDriver` / `BridgeGateway` contracts, strict Zod config loading
  (including `alexa.sslCertificateType` and optional `alexa.publishing` for the
  ASK CLI provider), the agent workspace router with aliases and fuzzy matching,
  Wait-with-Budget job orchestration, SQLite persistence (`jobs`, `sessions`,
  `user_context`, `pending_approvals`, audit logs), the policy engine with the
  4-digit PIN gate, the Level-0 / Level-1 `VoiceFormatter`, and the outbound
  contracts, `AlexacliOutboundProvider`, Echo/webhook notification channels, and
  `NotificationDispatcher`.
- **`drivers`:** protocol-specific `AgentDriver` implementations that normalize
  output into `session_bound`, `progress`, `needs_approval`, `completed`, and
  `error` events.
- **`alexa-skill`:** signature/timestamp verification, ASK intent handlers,
  localized speech, Alexa Progressive Response delivery, ASK `deviceId`
  extraction, `sslCertificateType` skill-package projection, and the
  `AlexaSkillPublisher` contract with the `AskCliSkillPublisher` subprocess
  provider plus deploy/status orchestrators.
- **`bridge-server`:** the public `POST /alexa` and `GET /healthz` listener plus a
  separate loopback-only `/api/*` listener for status, cancellation, approvals,
  and the last observed ASK device. The bridge runtime wires the outbound
  provider and notification dispatcher into `JobManager`.
- **`cli`:** reviewed, re-runnable setup; typed config management; `start`;
  `doctor`; `aata echo`; `aata skill auth|deploy|status`; read-only Tailscale and
  Cloudflare tunnel hints; safety checks, backups, and skill-package projection.
  Configuration changes require restarting the daemon.

---

## 4. Driver Contract & Supported Drivers

All drivers implement the normalized contract from `packages/core`:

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

Implemented drivers:

- **`acp`:** spawns any ACP-compatible binary over stdio JSON-RPC, performs
  `initialize` + `session/new` (or `session/load`), maps updates to progress and
  completion events, and bridges permission requests to `needs_approval`.
- **`antigravity`:** delegates to the ACP driver via `agy acp` (version-gated
  >= 1.5.5), validates the ACP handshake and resume support, uses plan session
  mode for `read-only`, and maps auth, quota, verification, model, and provider
  errors; supports optional model, effort, sandbox, agent, and add-dir settings.
- **`claude-code`:** uses `claude -p --output-format stream-json --verbose`, with
  `--resume` for continuations and `--permission-mode plan` for `read-only`.
- **`codex`:** uses `codex exec --json` / `codex exec resume`, with
  `--sandbox read-only` or `workspace-write` according to policy.
- **`hermes`:** spawns `hermes acp` (version-gated), searches common install
  locations, normalizes tool titles, and maps unconfigured-provider errors; can
  delegate to HTTP.
- **`opencode`:** detects 1.x versus 2.x. 1.x connects to `opencode serve` over
  HTTP + SSE; 2.x delegates to the ACP driver via `opencode acp`.
- **`http-agent`:** universal remote client supporting `webhook`, asynchronous
  `runs` (`/v1/runs` polling and cancel), and OpenAI-compatible
  `openai-chat` (`/v1/chat/completions`) modes with bearer or custom header auth.
- **`generic-cli`:** declarative executable + argument template for arbitrary
  CLIs. It never enforces read-only by itself and must be configured accordingly.

Outbound delivery uses a separate, equally strict pair of contracts in
`packages/core/src/outbound/`:

```ts
export interface AlexaOutboundProvider {
  readonly kind: string
  healthcheck(): Promise<HealthcheckResult>
  listDevices(): Promise<EchoDevice[]>
  speak(options: EchoSpeakOptions): Promise<void>
  command(options: EchoCommandOptions): Promise<void>
  ask(options: EchoCommandOptions): Promise<EchoAskResult>
}

export interface NotificationChannel {
  readonly id: string
  readonly type: 'alexa-echo' | 'webhook'
  send(event: NotificationEvent): Promise<NotificationDeliveryResult>
}
```

`AlexacliOutboundProvider` is the only bundled provider and always spawns
`alexacli` with an explicit argument array and `shell: false`. Notifications
fire only for asynchronous jobs that exceeded `syncBudgetMs`, are delivered
fire-and-forget, and are audited with the `notification.dispatch` action.

Skill publishing uses a separate subprocess-provider contract in
`packages/alexa-skill/src/publisher/`. `AskCliSkillPublisher` invokes
`ask smapi ...` with explicit argument arrays and `shell: false`; AATA never
reads or stores Amazon LWA tokens or `~/.ask/cli_config`. Deployments are limited
to `development`-stage create, manifest/model update, build polling, and
enablement; the manual `skill-package/` workflow remains the fallback.

Protocol constraints and version floors are enforced fail-closed. Do not loosen
them to make an integration work.

---

## 5. Engineering, Security & Code Conventions

### Security invariants

- **No shell injection:** always spawn subprocesses with explicit argument arrays
  (`spawn(bin, args, { shell: false })`). Never interpolate a voice transcript into
  a shell string.
- **Fail-closed auth:** require a valid ASK signature and timestamp, an exact
  `applicationId`, and a non-empty `allowedUserIds` allowlist. Refuse requests when
  configuration is missing or invalid. Never expose agent ports or `/api/*`
  publicly; only the bridge webhook sits behind the tunnel.
- **Execution policy:** enforce `read-only`, `confirm-write`, and `auto` per
  `(agent, workspace)`. `confirm-write` uses a strict 4-digit verbal PIN, stored
  only as a salted `scrypt` hash, with approval TTL and per-user lockout.
- **Read-only is per driver:** `claude-code` uses its plan permission mode, `acp`
  fails closed on write/execute tool calls, `antigravity` inherits the ACP guard
  with plan session mode, `opencode` 1.x rejects permission requests and 2.x
  inherits the ACP guard, and `generic-cli` relies on its configured command.
- **Outbound isolation:** `alexacli` commands and webhook deliveries are
  asynchronous and audited. Never log webhook secrets, `Authorization` headers,
  or Amazon tokens. A failing Echo or webhook must never fail a job, delay
  `POST /alexa`, or crash the daemon.
- **Skill publishing isolation:** Amazon account mutations happen only through
  `ask-cli` after explicit opt-in. Never read, store, or log LWA tokens,
  `~/.ask/cli_config`, or bearer tokens. SMAPI manifest/model temp files use an
  isolated `mkdtempSync` directory, mode `0o600` for files, and are deleted in a
  `finally` block.

### Engineering conventions

- **Offline testability:** every package must be testable without a physical Echo,
  live agent calls, or paid APIs. Use Alexa request fixtures, fake drivers, and
  subprocess fixtures.
- **Strict YAGNI:** do not build unrequested future-phase features. Preserve clean
  package boundaries so Phase 4 and later work fit naturally.
- **No architectural drift:** do not refactor runtime architecture, driver
  contracts, or CLI behavior while making cleanup or tooling changes.

### English-only repository rule

All repository documentation (`README.md`, `AGENTS.md`, `docs/*.md`), source code
identifiers, code comments, commit messages, and developer-facing CLI output must
be written in **English**.

The only exception is localized product content: voice catalogs, Alexa interaction
models, and test fixtures for non-English locales (`es-ES`, `es-MX`, `es-US`)
contain the localized strings those products require. Quoted voice commands in
English documentation are examples, not documentation prose.

### Minimal comments convention

Add a code comment only when it is strictly necessary and the information cannot
be inferred from the code, types, or symbol names.

- **Keep:** non-obvious invariants, security constraints (fail-closed rationale,
  header preservation for cryptographic verification), protocol/runtime/OS quirks
  (Alexa, ACP, OpenCode, Windows workarounds), and deliberate trade-offs. Explain
  *why*, never *what*.
- **Remove:** decorative section banners, narration of obvious code, JSDoc that
  restates a symbol name or TypeScript type, and commented-out code.

Review files individually. Never strip comments wholesale with a regex.

### Verification commands

Run these from the repository root before finishing any change:

```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test
```

`pnpm test` runs the full offline suite. Temporary targeted Vitest runs are fine
during development, but the final evidence must come from the full suite.
