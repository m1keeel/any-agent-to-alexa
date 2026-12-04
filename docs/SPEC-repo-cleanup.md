# SPEC: Repository Cleanup, Documentation Refresh, Comment Policy, and Lint/Format CI

## 1. Context & Goals

With the core bridge, drivers, voice localization, and AATA CLI implemented and prior historical specs/reviews removed in commit `b54bdad`, the repository needs a focused cleanup pass to establish long-term maintainability and engineering hygiene.

This specification covers five concrete workstreams:

1. **Repository & metadata cleanup** — remove leftover initial research files and stale references.
2. **Documentation refresh (`AGENTS.md` & `README.md`)** — remove broken links and historical phase/PR/issue clutter, keep both documents concise and accurate in English, and codify two new engineering rules in `AGENTS.md`:
   - All project documentation, code comments, specs, and repository files must be written in **English**.
   - Code comments must only be added when **strictly necessary** and **not inferable from the code itself**.
3. **Codebase comment cleanup** — audit and remove unnecessary comments across all packages and root TypeScript/JavaScript files while preserving genuinely valuable non-obvious comments.
4. **ESLint & Prettier setup** — add ESLint 9 (flat config) and Prettier with the agreed formatting rules, add root scripts, fix lint issues, and format the repository.
5. **CI workflow hardening** — run `pnpm lint`, `pnpm format:check`, and `pnpm typecheck` in `.github/workflows/ci.yml` alongside `pnpm build` and `pnpm test`.

---

## 2. Scope & Non-Goals

### In Scope
- Removing `alexa-agentes-guia.md` and cleaning stale `.gitignore` / `package.json` metadata.
- Rewriting `AGENTS.md` and `README.md` to reflect the current state of the repository cleanly.
- Removing unnecessary comments across `packages/*/src/**/*.ts`, `packages/*/test/**/*.ts`, `packages/drivers/test/fixtures/*.mjs`, `vitest.config.ts`, and `vitest.setup.ts`.
- Adding ESLint + Prettier configuration, devDependencies, and root npm scripts, and applying formatting/lint fixes across the repo.
- Updating `.github/workflows/ci.yml`.

### Non-Goals
- No behavioral or runtime feature changes (all existing unit/integration tests must continue to pass without weakening assertions).
- No refactoring of runtime architecture, driver contracts, or CLI behavior beyond minimal changes required to satisfy ESLint rules.
- Do not modify localized user-facing voice catalogs or Alexa interaction models (`packages/core/src/voice/locales/es.json`, `packages/alexa-skill/skill-package/interactionModels/custom/es-*.json`, `tests/fixtures/alexa/es-*.json`) into English — those are product localization assets, not project documentation.
- Do not add Git hooks (e.g., Husky/lint-staged) unless explicitly requested later.

---

## 3. Workstream 1: Repository & Metadata Cleanup

1. **Delete `alexa-agentes-guia.md`** from the repository root (the historical research notes remain in git history).
2. **Update `.gitignore`**:
   - Remove the stale `!docs/reviews/` and `!docs/reviews/**` exceptions (keep `docs/*` and `!docs/SPEC-*.md` so active specs can be tracked when needed).
3. **Update `packages/drivers/package.json`**:
   - Update `"description"` to accurately list all implemented drivers (`acp`, `claude-code`, `codex`, `hermes`, `opencode`, `http-agent`, `generic-cli`).
4. **Check for untracked OS junk** (such as `packages/alexa-skill/skill-package/interactionModels/.DS_Store` if present locally) and ensure no `.DS_Store` is ever committed.

---

## 4. Workstream 2: Rewrite `AGENTS.md`

Rewrite `AGENTS.md` in **English** so it serves as a clean, concise, living specification and rulebook for coding agents.

### What to Remove
- Broken links to deleted `docs/SPEC-*.md`, `docs/reviews/`, and `alexa-agentes-guia.md`.
- Historical delivery logs (closed issue numbers `#2`–`#23`, PR numbers `#16`/`#19`, "Phase 1 / Phase 2 gaps / Post-Phase-2 / AATA CLI refactor" status summaries, manual Echo checklist notes).

### What to Include
1. **Project Mission & Current Scope**: concise summary of the self-hosted voice-to-agent bridge (`User → Alexa → Bridge Daemon → Agent Driver → VoiceFormatter → Alexa`) and planned future phases (Phase 3: outbound notifications + `alexa-mcp`; Phase 4: optional Relay + OAuth).
2. **Locked-In Architectural Decisions**:
   - Self-hosted first (`aata-agents` / `aata` CLI, future Docker).
   - Direct Alexa HTTPS endpoint (no AWS Lambda required in core), decoupled from orchestration.
   - TypeScript / Node.js 22.13+ strict ESM monorepo (`pnpm`, `tsc -b`, `vitest`).
   - Local + remote agent routing topology.
   - Fail-closed transport/identity security and per-(agent, workspace) execution policies (`read-only` | `confirm-write` | `auto`).
3. **Package Architecture & Strict Dependency DAG**:
   - `packages/core`, `packages/drivers`, `packages/alexa-skill`, `packages/bridge-server`, `packages/cli` (`aata-agents`).
   - Explicit DAG rules (`core` has zero deps on other workspace packages; `drivers` depends only on `core`; `alexa-skill` depends only on `core` and ASK SDKs).
   - Concise summary of each layer's responsibilities (Alexa intents, Router, Wait-with-Budget, SQLite store, PolicyEngine & 4-digit PIN gate, Level-0/Level-1 VoiceFormatter).
4. **Driver Contract (`AgentDriver`) & Supported Drivers**:
   - Keep the normalized TypeScript interface snippet (`SecurityMode`, `AgentCapabilities`, `RunInput`, `NormalizedEvent`, `RunHandle`, `AgentDriver`).
   - Concise bullet list of the 7 implemented drivers (`acp`, `claude-code`, `codex`, `hermes`, `opencode`, `http-agent`, `generic-cli`) with key protocol constraints.
5. **Engineering, Security & Code Conventions**:
   - **No Shell Injection**: always `spawn(bin, args, { shell: false })`; never pass voice transcripts through a shell.
   - **Fail-Closed Auth**: require `applicationId` + `allowedUserIds` allowlist + ASK signature/timestamp verification; never expose agent ports or `/api/*`.
   - **Offline Testability**: all packages must remain testable without physical Echo hardware or live paid APIs.
   - **English-Only Repository Rule (NEW)**:
     - All repository documentation (`README.md`, `AGENTS.md`, `docs/SPEC-*.md`), source code identifiers, code comments, commit messages, and developer-facing CLI output must be written in **English**.
     - *Exception*: user-facing voice localization catalogs, Alexa interaction models, and test fixtures for non-English locales (e.g., `es-ES`, `es-MX`, `es-US`) naturally contain localized strings for those languages.
   - **Minimal Comments Convention (NEW)**:
     - Only add code comments when **strictly necessary** and when the information **cannot be inferred from the code, types, or symbol names themselves**.
     - **Allowed comments**: non-obvious invariants, security constraints (e.g., fail-closed rationale, header preservation for cryptographic verification), protocol/runtime/OS quirks (e.g., Alexa/ACP/OpenCode/Windows workarounds), or deliberate non-obvious trade-offs ("why", never "what").
     - **Disallowed comments**: decorative section banners (`// -----`), comments narrating obvious code, JSDoc blocks that merely restate the symbol name or TypeScript types, and commented-out code.
   - **Strict YAGNI**: do not build unrequested future-phase features; preserve clean boundaries.
6. **Verification Commands**:
   - Document the standard local/CI checks every agent should run before finishing a change:
     - `pnpm lint`
     - `pnpm format:check`
     - `pnpm typecheck`
     - `pnpm build`
     - `pnpm test`

---

## 5. Workstream 3: Rewrite `README.md`

Rewrite `README.md` in **English** so it is clean, welcoming, and focused on current usage, architecture, security, and contribution.

### What to Remove
- All broken links to `docs/SPEC-*.md`, `docs/reviews/`, and `alexa-agentes-guia.md`.
- Historical status banners, "Verified End-to-End" phase logs, "Known Issues" entries that merely list already-fixed issues (`#2`–`#18`), and completed-phase changelogs in the Roadmap.
- Stale statements such as *"ESLint/Prettier are not configured yet"* and *"docs/SPEC-*.md and docs/reviews/** are tracked"*.

### What to Include
1. **Title & Concise Pitch**: what `any-agent-to-alexa` (`aata-agents`) is and example voice commands.
2. **Features**: concise list of current capabilities (no Lambda required, Wait-with-Budget, 7 drivers including version-aware OpenCode, voice routing & aliases, SQLite persistence, 4-digit verbal PIN `confirm-write` gate, live narration & Progressive Responses, Level-0/Level-1 VoiceFormatter, `es-ES`/`es-MX`/`es-US`/`en-US` locales, `aata` CLI).
3. **Architecture Overview**: ASCII diagram, concise request lifecycle, session model summary, and Wait-with-Budget summary.
4. **Repository Structure & Tech Stack**: accurate tree (without deleted `docs/SPEC-*` or `alexa-agentes-guia.md`) and strict dependency DAG.
5. **Quick Start**:
   - Prerequisites (Node >= 22.13, pnpm >= 9, Amazon developer account + Echo/simulator, HTTPS tunnel).
   - Setup & pairing with `aata setup`, `aata setup --resume`, `aata doctor`, `aata start`.
   - Exposing only port `3456` (Tailscale Funnel / Cloudflare Tunnel) and configuring the Alexa Developer Console.
   - Concise OpenCode 1.x/2.x configuration note (keep it brief and practical).
6. **Security Model**: concise bullet list of fail-closed auth, dual listeners, no shell injection, execution policies, and per-driver `read-only` caveats.
7. **Development & Testing**:
   - Commands: `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm build`, `pnpm test`, `pnpm test:watch`.
   - Brief package test coverage overview and publishing checklist.
8. **Current Limitations & Roadmap**:
   - Only *actual* current limitations (no hot-reload on config changes, manual Alexa Developer Console steps, unimplemented Phase 3/4 features).
   - Short forward-looking Roadmap (Phase 3: outbound notifications + `alexa-mcp`, Docker packaging; Phase 4: optional Relay + OAuth universal skill).

---

## 6. Workstream 4: Codebase Comment Cleanup

Audit all TypeScript and JavaScript files in the repository (`packages/*/src/**/*.ts`, `packages/*/test/**/*.ts`, `packages/drivers/test/fixtures/*.mjs`, `vitest.config.ts`, `vitest.setup.ts`) and remove comments that violate the new **Minimal Comments Convention**.

### Decision Rubric

| Category | Action | Examples from this repo |
|---|---|---|
| Decorative section banners | **Delete** | `// -------------------------------------------------------------------------` in `sqlite-store.ts`, `jobs/index.ts`, `http-agent/index.ts`, `app.ts` |
| Redundant JSDoc restating name/type/default | **Delete** | `/** Timeout (ms) for the outbound HTTPS call. Default 1500. */`, `/** Removes a previously generated managed package (used by tests/rollback). */`, `/** Absolute path to the bundled ASK CLI v2 skill-package/ templates. */` |
| Inline narration of obvious code | **Delete** | `// Explicit reset: forget the agent session and the last-job pointer.` directly above `resetConversation()` |
| Non-obvious security invariants | **Keep** (tighten if verbose) | `// Fail closed: never execute a skill during pairing...` (`pairing.ts`); `// Alexa now signs with Signature-256... never rewrite the headers` (`verifier.ts`) |
| Non-obvious runtime/protocol/OS quirks | **Keep** (tighten if verbose) | Windows `.mjs` spawn workaround (`vitest.setup.ts`); `// Even an injected fetch that ignores AbortSignal must never delay...` (`progressive.ts`); `// Diagnostics must never create a database or recover live jobs...` (`doctor.ts`); ACP `session/load` replay isolation invariants |
| Public contract JSDoc (`packages/core/src/contracts/` etc.) | **Apply same strict rule** | Delete JSDoc that merely restates the type/property name; keep only concise notes explaining non-obvious semantics or behavioral contracts |
| Commented-out code | **Delete** | Any dead code left in comments |
| Non-English comments (if any) | **Translate or delete** | Keep only if strictly necessary, written in English |

### Execution Notes
- Do not change runtime logic while cleaning comments.
- Review each file carefully rather than blindly stripping all comments with a regex — preserving the high-signal security and protocol comments is essential.

---

## 7. Workstream 5: ESLint & Prettier Setup

### 7.1 Dependencies (Root `package.json` `devDependencies`)
Install compatible versions with `pnpm add -D -w`:
- `eslint` (`^9.x`)
- `@eslint/js` (`^9.x`)
- `typescript-eslint` (`^8.x`)
- `eslint-config-prettier`
- `globals`
- `prettier` (`^3.x`)

### 7.2 Prettier Configuration
Create `.prettierrc.json` at the repo root with **only** the user-requested overrides so all other options stay at Prettier's defaults (`printWidth: 80`, `tabWidth: 2`, `trailingComma: "all"`, `arrowParens: "always"`, etc.):

```json
{
  "semi": false,
  "singleQuote": true
}
```

Create `.prettierignore` at the repo root:

```gitignore
dist/
node_modules/
artifacts/
pnpm-lock.yaml
tests/fixtures/
.any-agent-alexa/
.agents/
.claude/
.kiro/
*.tsbuildinfo
```

### 7.3 ESLint Configuration (`eslint.config.mjs`)
Create a flat config `eslint.config.mjs` at the repo root:
- Global ignores: `dist/**`, `**/dist/**`, `node_modules/**`, `artifacts/**`, `.any-agent-alexa/**`, `.agents/**`, `.claude/**`, `.kiro/**`.
- Base configs:
  - `js.configs.recommended`
  - `...tseslint.configs.recommended`
- Language options:
  - `globals: globals.node` across `.ts`, `.mjs`, `.js` files (covers Node built-ins in source, tests, and `packages/drivers/test/fixtures/*.mjs`).
- Targeted rules:
  - `eqeqeq: ['error', 'always']`
  - `@typescript-eslint/consistent-type-imports: ['error', { prefer: 'type-imports', fixStyle: 'inline-type-imports' }]` (aligned with `verbatimModuleSyntax: true` in `tsconfig.base.json`)
  - `@typescript-eslint/no-unused-vars: ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }]`
- Test overrides (`packages/*/test/**/*.ts`, `vitest.setup.ts`):
  - Keep rules clean; only relax a rule in tests if genuinely necessary and documented why (prefer fixing real issues over disabling rules).
- Final entry: `eslintConfigPrettier` (from `eslint-config-prettier`) to disable any formatting rules that conflict with Prettier.

### 7.4 Root `package.json` Scripts
Add the following scripts to root `package.json`:

```json
{
  "scripts": {
    "build": "tsc -b",
    "typecheck": "pnpm -r exec tsc --noEmit",
    "lint": "eslint .",
    "lint:fix": "eslint . --fix",
    "format": "prettier --write \"**/*.{ts,mjs,js,json}\"",
    "format:check": "prettier --check \"**/*.{ts,mjs,js,json}\"",
    "test": "vitest run",
    "test:watch": "vitest",
    "clean": "pnpm -r exec rm -rf dist *.tsbuildinfo"
  }
}
```

*(Note: verify that `.prettierignore` properly excludes `dist/`, `node_modules/`, `pnpm-lock.yaml`, and `tests/fixtures/` when running `pnpm format:check`.)*

### 7.5 Fixing Lint & Formatting Across the Codebase
- Run `pnpm lint` and resolve all reported errors cleanly in code (avoid scattering `eslint-disable` comments; if an exceptional suppression is truly unavoidable, justify it inline with a concise reason).
- Run `pnpm format` to apply Prettier across all matching `.ts`, `.mjs`, `.js`, and `.json` files (respecting `.prettierignore`).

---

## 8. Workstream 6: CI Workflow Update

Update `.github/workflows/ci.yml` so the `test-and-build` job runs all quality gates in a clear order:

1. `pnpm install --frozen-lockfile`
2. `pnpm lint`
3. `pnpm format:check`
4. `pnpm typecheck`
5. `pnpm build`
6. `pnpm test`

Keep existing workflow triggers (`pull_request`, `push` on `main`, `workflow_dispatch`), `permissions: { contents: read }`, concurrency settings, and Node 22.x / pnpm setup.

---

## 9. Recommended Implementation Order

To minimize diff churn and catch issues early, implement in this order:

1. Repository & metadata cleanup (`alexa-agentes-guia.md`, `.gitignore`, `packages/drivers/package.json`).
2. Rewrite `AGENTS.md` and `README.md`.
3. Audit and clean up unnecessary code comments across all packages and root `.ts`/`.mjs` files.
4. Install ESLint + Prettier dependencies and add `.prettierrc.json`, `.prettierignore`, `eslint.config.mjs`, and `package.json` scripts.
5. Run `pnpm lint` and fix all lint errors cleanly.
6. Run `pnpm format` to normalize formatting across all `.ts`, `.mjs`, `.js`, and `.json` files.
7. Update `.github/workflows/ci.yml`.
8. Run the full verification suite and inspect `git diff --stat`.

---

## 10. Acceptance Criteria

- [ ] `alexa-agentes-guia.md` is removed from the repository.
- [ ] `.gitignore` and `packages/drivers/package.json` are cleaned up.
- [ ] `AGENTS.md` and `README.md` are rewritten in English, contain zero broken links to deleted `docs/` files, and have no historical phase/PR/closed-issue clutter.
- [ ] `AGENTS.md` explicitly documents the **English-only repository rule** and the **minimal code comments convention**, plus the full verification command list.
- [ ] Unnecessary comments (banners, redundant JSDoc, obvious line narration) are removed across the codebase while non-obvious security, protocol, and OS quirk comments are preserved.
- [ ] `eslint.config.mjs`, `.prettierrc.json` (`semi: false`, `singleQuote: true`), and `.prettierignore` are configured and working.
- [ ] `.github/workflows/ci.yml` runs `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm build`, and `pnpm test`.
- [ ] All five commands pass cleanly locally with exit code `0`:
  ```bash
  pnpm lint
  pnpm format:check
  pnpm typecheck
  pnpm build
  pnpm test
  ```
