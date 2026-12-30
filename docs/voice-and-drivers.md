# Voice UX, Sessions & Drivers

This guide explains how AATA handles live-call voice conversations, session
persistence, Wait-with-Budget orchestration, ACP process pooling, and OpenCode
1.x / 2.x detection.

---

## Live-Call Conversation & One-Shot Usage

AATA supports asking an agent in a single utterance without first opening the
skill and waiting for a greeting:

> _"Alexa, ask my agent to have OpenCode check the tests."_
>
> _"Alexa, dile a mi agente que OpenCode revise los tests."_

After the first ask, `user_context.active_agent_id` keeps the active agent
sticky: follow-up utterances such as _"check the tests again"_ or _"ahora
consulta qué versión de node está instalada"_ route to the same agent and its
stored session without repeating `"ask <agent>"` / `"dile a <agent>"`. Resumed
sessions send the clean user prompt to the driver without re-injecting the
prompt instruction, saving tokens and latency.

You can switch context with guided two-step phrases such as _"switch agent"_ /
_"switch project"_ (English) or _"cambia de agente"_ / _"cambia de proyecto"_
(Spanish). AATA lists up to five numbered options (for example _"1, Claude; 2,
OpenCode"_) and accepts either the number (_"option 2"_ / _"opción 2"_) or the
name. When only one alternative exists, it asks for a yes/no confirmation; an
unrecognized target falls back to the numbered list instead of a dead end.

### Voice configuration

```json
{
  "voice": {
    "dialogStyle": "live",
    "progressDetail": "smart"
  }
}
```

- **`voice.dialogStyle`**
  - `"live"` *(default)*: short greeting driven by `getActiveContext` —
    `"{agent} is on the line. Go ahead."` / `"Te escucho."`, or `"Which agent
    would you like to talk to?"` when no agent is active — always with a subtle
    reprompt.
  - `"guided"`: the full `welcome` / `welcomeReprompt` explanation.
- **`voice.progressDetail`**
  - `"off"`: generic working text only.
  - `"general"`: category phrases only (e.g. _"Claude is editing code"_).
  - `"smart"` *(default)*: localized target-aware phrases using sanitized
    targets only (file basename, safe base command, or web host). Sensitive
    filenames, flags, arguments, paths, credentials, and query strings are never
    spoken or stored.

Progressive Responses send at most `alexa.progressiveResponse.maxDirectives`
(default `2`, range `1..3`) phase-change directives per turn, spaced by
`minUpdateIntervalMs` (default `2400`) after the initial `delayMs` (default
`1200`), and never repeat identical speech. `AMAZON.YesIntent` never approves a
`needs_approval` job or bypasses the 4-digit PIN gate; `"Yes"` / `"Sí"` during
`agent_followup` is forwarded through the normal policy pipeline.

### Speaking naturally with Alexa carriers

Alexa requires a carrier phrase around every `AMAZON.SearchQuery` slot and
strips that phrase before filling `intent.slots.query.value`. AATA uses only
non-semantic wrapper phrases in the interaction models so action verbs and
question words are not silently dropped before reaching the agent or audit log.
Keep the wrapper neutral and put the full request after it:

- English: _"tell Claude to check the tests"_ / _"tell me what files exist"_ /
  _"now create a task list"_.
- Spanish: _"dile a Claude que revise los tests"_ / _"dime qué archivos hay"_ /
  _"ahora crea una lista de tareas"_.

When an agent ends with a follow-up question, say _"no"_ to decline it: AATA
keeps the call open with a neutral acknowledgement and does not create a job or
ask for a PIN. To end the call, say _"stop"_, _"close"_, or _"exit"_ (English)
or _"salir"_ / _"cerrar"_ (Spanish).

---

## Request Lifecycle & Wait-with-Budget

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/lifecycle-dark.svg" />
  <img alt="Wait-with-Budget and Live-Call request lifecycle" src="./assets/lifecycle-light.svg" />
</picture>

1. Alexa sends a signed JSON request to `POST /alexa` over HTTPS (Tailscale
   Funnel, Cloudflare Tunnel, or a VPS reverse proxy).
2. Fastify preserves the raw request body for ASK signature verification, then
   validates `applicationId` and the `userId` allowlist.
3. `ask-sdk-core` routes the intent to a thin handler that delegates to
   `BridgeGateway` with zero agent-specific logic.
4. `JobManager.ask()` resolves the agent and workspace, enforces policy,
   persists a job in SQLite, and starts or reuses the driver.
5. Driver events (`session_bound`, `progress`, `completed`, `error`,
   `needs_approval`) update SQLite.
6. If the job finishes within `syncBudgetMs` (default **5000 ms**, configurable
   `1000–6500` inside Alexa's ~8 s hard limit), Alexa speaks the formatted
   answer in the same turn. Otherwise it speaks the latest smart progress plus a
   brief continuation prompt and keeps the session open with a reprompt.
7. `StatusIntent`, `ResultIntent`, and active-wait `AMAZON.YesIntent` use
   **Wait-on-Check**: they wait up to `syncBudgetMs` for completion, an approval
   prompt, or the next milestone while streaming phase-change Progressive
   Responses. Saying `No` detaches the job for opt-in background notifications.
8. When a background job later completes, fails, or needs approval, the
   notification dispatcher speaks the outcome on the bound Echo and/or posts a
   webhook. Synchronous answers never trigger a duplicate notification.

---

## Session Model

| Layer          | Scope                                                     | Persistence                                             |
| -------------- | --------------------------------------------------------- | ------------------------------------------------------- |
| Alexa session  | One short conversation with the Echo                      | Managed by Alexa; the bridge does not store it          |
| Bridge context | `activeAgentId`, `activeWorkspaceId`, `lastJobId`         | SQLite `user_context`, per `userId`                     |
| Agent session  | The agent's own session (ACP / OpenCode / CLI session id) | SQLite `sessions`, per `(userId, agentId, workspaceId)` |
| Job            | Prompt, status, full result, spoken result                | SQLite `jobs`                                           |

- `LaunchRequest` continues the active conversation by default. Setting
  `sessions.resetOnLaunch: true` clears the user's agent sessions while keeping
  `last_job_id`, so new asks start fresh while _"read me the result"_ still
  works. Sessions are never cleared while a job is queued, running, or awaiting
  a PIN.
- `sessions.ttlMs` lazily expires idle sessions at ask time and disposes any
  pooled driver process for that session.
- Ephemeral conversational state (`pendingAction`: `confirm_new_session`,
  `waiting_for_job`, `agent_followup`, `select_target`, or `confirm_action`)
  lives only in Alexa `sessionAttributes`, never in SQLite.
- Switching agents preserves each agent's session independently;
  `SwitchContextIntent` asks whether to start a new session when the target
  already has one and only clears that agent on `Yes`. History is never copied
  between agents.

---

## ACP Keep-Alive Pool

ACP-backed drivers (`acp`, `antigravity`, `hermes`, and OpenCode 2.x) keep idle
subprocesses warm between consecutive turns of the same conversation to eliminate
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

- `keepAliveMs` defaults to `120000` (2 minutes); set `0` to disable pooling and
  spawn per turn.
- Warm processes are isolated by a deterministic SHA-256 fingerprint of command,
  args, normalized `cwd`, `securityMode`, session options, sorted env pairs,
  `mcpServers`, and bound `sessionId`. A `read-only` process is never reused for
  `confirm-write` or `auto`.
- Up to 4 idle processes are retained with LRU eviction; children terminate
  cleanly on TTL expiry, error, cancel, session disposal, eviction, or daemon
  shutdown.

---

## OpenCode 1.x and 2.x

The native `opencode` driver supports both generations from one agent entry:

- Runs `<opencodeBinary> --version` (`shell: false`, short timeout) and enforces
  OpenCode 1.x >= `1.18.31` or 2.x >= `2.0.14`.
- **1.x** uses HTTP + SSE (`/session`, `/event`, `/prompt_async`,
  `/global/health`).
- **2.x** delegates to the ACP driver as `<binary> acp`, with
  `OPENCODE_CLIENT=acp` and `OPENCODE_ENABLE_QUESTION_TOOL=false`.
- `version: "auto"` follows the detected major; explicit `version` or
  `transport` conflicts fail closed with `OPENCODE_VERSION_MISMATCH` or
  `OPENCODE_TRANSPORT_MISMATCH`.
- Detection runs on the bridge host, so `opencodeBinary` must be installed
  locally even when `baseUrl` points at a remote OpenCode 1.x server.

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

ACP does not accept model or agent flags from the bridge; OpenCode reads them
from the project or global `opencode.json`. Use a paid model to avoid the
free-model privacy refusal:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/deepseek-v4.1-flash",
  "instructions": ["AGENTS.md"]
}
```
