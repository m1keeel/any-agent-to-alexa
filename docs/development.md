# Development, Testing & Contributing

This guide covers the monorepo architecture, security invariants, local test
suite, adding community locales, and publishing packages. See
[`AGENTS.md`](../AGENTS.md) for the authoritative architectural rules.

---

## Repository Structure & Dependency DAG

```text
any-agent-to-alexa/
├── packages/
│   ├── core/                 # contracts, config, SQLite, router, policy, jobs, voice, outbound
│   ├── drivers/              # acp, antigravity, claude-code, codex, hermes, opencode, http-agent, generic-cli
│   ├── alexa-skill/          # verifier, ASK handlers, progressive responses, skill-package/, publisher
│   ├── bridge-server/        # Fastify public webhook + loopback admin/approvals API
│   └── cli/                  # `aata-agents` package and `aata` executable
├── skills/
│   ├── aata-setup/           # Agent Skill for onboarding and reconfiguration
│   └── aata-echo/            # Agent Skill for reverse Echo control
├── tests/fixtures/alexa/     # Alexa RequestEnvelope fixtures for all locales
├── docs/                     # user & contributor guides plus dark/light SVG assets
└── AGENTS.md                 # architecture rules and engineering conventions
```

Strict package dependency DAG:

```text
cli ──▶ bridge-server ──▶ alexa-skill ──▶ core
                     ├──▶ drivers     ──▶ core
```

- `core` depends only on `zod` and Node built-ins.
- `drivers` depends only on `core`.
- `alexa-skill` depends only on `core` and ASK SDK packages (zero agent logic).

---

## Tech Stack

- **Runtime:** Node.js 22.13+ / TypeScript strict ESM (`NodeNext`, project
  references).
- **Monorepo:** pnpm workspaces, `tsc -b`, and Vitest.
- **Tooling:** `oxlint` and Prettier for linting and formatting.
- **HTTP server:** Fastify 5 with Pino structured logging and two isolated
  listeners (`:3456` public webhook, `:3457` loopback admin API).
- **Alexa:** `ask-sdk-core` + `ask-sdk-express-adapter` signature and timestamp
  verification; ASK CLI v2 `skill-package/` projection and opt-in `ask-cli`
  deployment.
- **Validation:** Zod for bridge config and every driver config.
- **Persistence:** built-in `node:sqlite` (`DatabaseSync`, WAL, prepared
  statements).
- **Echo outbound:** `buddyh/alexa-cli` (`alexacli`) spawned with explicit
  argument arrays and `shell: false`.

---

## Build & Offline Test Suite

The entire test suite runs **100% offline** — no Echo device, live agent calls,
or paid APIs are required.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test            # full offline suite
pnpm test:watch      # watch mode
```

`pnpm typecheck` runs `tsc -p tsconfig.typecheck.json --noEmit` across
`packages/*/src`, `packages/*/test`, `vitest.config.ts`, and `vitest.setup.ts`.
`pnpm build` (`tsc -b`) builds `src/` only.

### Standalone Native Binaries (Bun 1.5 AOT)

The primary zero-dependency installation channel compiles the CLI into a
self-contained native binary with Bun 1.5 AOT compilation. Contributors do not
need Bun for the standard verification commands above; the binary workflow is
opt-in and requires Bun `>= 1.5.0`.

```bash
pnpm build:binary
pnpm verify:binary
# Optional experimental trim path (off by default):
pnpm build:binary -- --trim
```

- `pnpm build:binary` compiles the host OS/architecture into
  `artifacts/binaries/aata` (`aata.exe` on Windows) using
  `bun build --compile --aot` with `--no-compile-autoload-dotenv` and
  `--no-compile-autoload-bunfig` so a compiled binary never silently loads
  `.env` or `bunfig.toml` from its working directory.
- Runtime assets are embedded via `--asset` instead of duplicating versions or
  templates in source: `packages/cli/package.json`,
  `packages/bridge-server/package.json`, `packages/drivers/package.json`, and
  `packages/alexa-skill/skill-package`. Keep this list in
  `scripts/build-binary.mjs` in sync with any new runtime asset reads.
- `pnpm verify:binary` runs the offline smoke suite against the compiled binary
  from an isolated temporary directory outside the repository (version parity,
  help output, symlink invocation, `.env` isolation, embedded `skill-package`
  projection, `skill configure` regeneration, `doctor --json` Bun standalone
  detection, and live daemon `/healthz`, `/api/status`, SQLite, and clean
  shutdown).
- Bun AOT `--aot` does not cross-compile, so every target is built and verified
  on a native GitHub Actions runner: `darwin-arm64` (`macos-latest`),
  `linux-x64` (`ubuntu-latest`), `linux-arm64` (`ubuntu-24.04-arm`), and
  `windows-x64` (`windows-latest`). `--trim` stays off by default and is only
  available as an explicit local opt-in.

Release checklist (npm + standalone binaries):

1. Bump versions across `package.json` and `packages/*/package.json`, run
   `pnpm clean && pnpm build && pnpm verify:packs`, and run the full offline
   test suite.
2. Merge to `main`, then tag the release and push the tag to build, verify, and
   publish all four native archives plus `SHA256SUMS.txt` and all five npm
   packages (via npm Trusted Publishing / OIDC) through
   `.github/workflows/release-binaries.yml`:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

### Package test coverage

- **`core`:** fail-closed config validation, SQLite migrations (including
  progress-target columns) and crash recovery, locale manifest/catalog parity
  and custom locales, fuzzy routing and ambiguity, leading-agent parsing, policy
  and PIN lockout, sticky context and session clearing, `JobManager`
  sync/async/timeout/cancel and Wait-on-Check flows, progress sanitization and
  `progressDetail` modes, `VoiceFormatter`, quiet hours, outbound channels, and
  opt-in `job.progress` throttling/suppression.
- **`drivers`:** Claude NDJSON and Codex JSONL target extraction, ACP JSON-RPC
  over stdio (session load, replay isolation, retries, permission gates,
  keep-alive pool reuse/isolation/TTL/LRU/cancel/dispose/shutdown), Antigravity
  version/handshake/error mapping, Hermes version/env/ACP, HTTP agent modes,
  OpenCode 1.x SSE and 2.x ACP matrices, and `generic-cli` injection checks.
- **`alexa-skill`:** signature verification, request and intent fixtures in all
  four locales, interaction-model contracts (zero sample collisions, one-shot
  carriers, `AMAZON.YesIntent` / `AMAZON.NoIntent`), live/guided greetings,
  reprompts, live-call state machine and PIN safety, multi-step progressive
  responses, Wait-on-Check handlers, `deviceId` forwarding, `skill-package`
  projection, and `ask-cli` publisher tests with a fake `ask` binary.
- **`bridge-server`:** Fastify `inject()` tests for health, Alexa webhook,
  loopback admin API, approvals, device inspection, bearer auth, and shutdown.
- **`cli`:** command tree and binaries, guided setup and resume, typed config
  commands, `aata echo` (fake `alexacli`), `aata skill auth|deploy|status` (fake
  `ask`), Tailscale/Cloudflare tunnel detection, outbound doctor checks,
  redaction, backups/conflicts, and setup-state persistence.

---

## Security Invariants Reference

- **Fail-closed Alexa auth:** ASK signature + timestamp verification, exact
  `applicationId`, and non-empty `allowedUserIds`. `devBypassSignature` is
  rejected when `NODE_ENV=production`.
- **Dual listeners:** public listener exposes only `POST /alexa` and
  `GET /healthz`; `/api/*` binds strictly to loopback (`127.0.0.1`) with
  optional bearer token (`timingSafeEqual`).
- **No shell injection:** every subprocess (`drivers`, `alexacli`, `ask-cli`)
  uses `spawn(command, args, { shell: false })` with explicit argument arrays.
- **Verbal PIN gate:** `confirm-write` uses a 4-digit verbal PIN stored only as
  a salted `scrypt` hash, with approval TTL, per-user lockout, pre-flight and
  mid-run gates. `AMAZON.YesIntent` can never approve a `needs_approval` record
  or bypass a PIN gate.
- **Read-only caveats:** enforced per driver (`claude-code` plan mode, `codex`
  `read-only` sandbox, `acp` / `antigravity` / `hermes` / OpenCode 2.x
  fail-closed tool & command allowlist guard, OpenCode 1.x rejects permission
  requests, `generic-cli` relies on its configured command).
- **Progress target sanitization:** fail-closed; only plain basenames (rejecting
  `.env*`, keys, tokens, secrets, credentials), safe base commands, and
  hostnames can be spoken or persisted.
- **ACP pool isolation:** pooled children are keyed by command, args, `cwd`,
  `securityMode`, session options, env, `mcpServers`, and `sessionId`.
- **Immutable platform words:** Amazon reserved wake words (`alexa`, `amazon`,
  `echo`, `skill`, `app`) remain hardcoded in TypeScript and cannot be weakened
  by locale JSON.

---

## Adding a Locale

Community contributions for phrases or new languages primarily touch JSON:

1. Add one entry to `packages/core/src/voice/locales-manifest.json` with
   `locale`, `voiceCatalog`, `language`, `region`, `label`, and
   `defaultInvocationName`. Extend the `SupportedLocale` literal union in
   `packages/core/src/voice/locales-manifest.ts` if adding a new locale tag.
2. Copy `packages/core/src/voice/locales/en.json` to
   `packages/core/src/voice/locales/<voiceCatalog>.json` (for example `pt.json`)
   and translate every message, formatter, dialog, routing, and invocation key.
   Keep all keys and placeholders identical; matching arrays are plain literal
   strings (escaped before regex compilation).
3. Register the catalog in `packages/core/src/voice/catalog.ts`: import
   `./locales/<voiceCatalog>.json` with `{ type: 'json' }` and add it to
   `BUILTIN_LOCALES`. Regional locales reusing an existing `voiceCatalog` do not
   need a new import.
4. Add `packages/alexa-skill/skill-package/interactionModels/custom/<locale>.json`
   with the required intents (`AMAZON.YesIntent`, `AMAZON.NoIntent`), one-shot
   carriers, and zero duplicate sample strings across intents. Add the locale to
   `skill-package/skill.json`.
5. Add locale fixtures under `tests/fixtures/alexa/` and run the full
   verification suite (`pnpm lint`, `pnpm format:check`, `pnpm typecheck`,
   `pnpm build`, `pnpm test`).

---

## Publishing Packages

The public CLI package is `aata-agents`; internal `@any-agent-alexa/*` runtime
packages are published publicly in topological order. Before any release:

```bash
pnpm clean
pnpm build
pnpm verify:packs
pnpm typecheck
pnpm test
```

`pnpm verify:packs` checks packed tarballs for unresolved `workspace:*`
protocols, dangling source maps, required `LICENSE`/`README.md` files, both
`aata` / `aata-agents` binaries, and bundled `alexa-skill/skill-package`
templates. Use `pnpm pack:packages` to inspect tarballs locally.
