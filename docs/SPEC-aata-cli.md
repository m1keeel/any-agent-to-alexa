# AATA CLI, Guided Setup & Configuration Management — Engineering Specification

**Status:** Approved for Implementation After Cleanup Issues #20–#23  
**Source of Truth:** [AGENTS.md](../AGENTS.md) · [README.md](../README.md) · [SPEC-phase2.md](./SPEC-phase2.md) · [SPEC-phase2-gaps.md](./SPEC-phase2-gaps.md)  
**Prerequisites:** [#20](https://github.com/m1keeel/any-agent-to-alexa/issues/20) · [#21](https://github.com/m1keeel/any-agent-to-alexa/issues/21) · [#22](https://github.com/m1keeel/any-agent-to-alexa/issues/22) · [#23](https://github.com/m1keeel/any-agent-to-alexa/issues/23)  
**UX Reference:** [`morluto/rea`](https://github.com/morluto/rea), especially its `rea-agents` package / `rea` binary split and reviewed, re-runnable setup flow  
**Decisions Validated with Maintainer (2026-12-03):** publish `aata-agents` and all internal runtime packages publicly; use conservative Amazon invocation-name validation; treat the generated skill-package directory as AATA-managed with mandatory backups before replacement

This specification defines the complete refactor of the current `any-agent-alexa` CLI into **`aata`**, including npm distribution, an English-only guided setup, typed configuration-management commands, safe configuration writes, generated Alexa skill packages, resumable first-run onboarding, and fail-closed Alexa user pairing.

The intended first-run experience is:

```bash
npx aata-agents setup
# review the local plan and follow the printed manual Alexa Developer Console steps
npx aata-agents setup --resume
# finish pairing, then start the daemon and test the Echo
```

For regular use:

```bash
npm install --global aata-agents
aata setup
```

---

## 1. Locked Product & Architecture Decisions

1. **English-Only CLI and Wizard:**
   - Every CLI prompt, label, hint, progress message, warning, error, plan, completion message, and next-step instruction introduced by this refactor MUST be in English.
   - Do not add a CLI i18n framework or Spanish CLI catalogs in this iteration.
   - This decision is independent of Alexa's spoken locales. Existing `es`/`en` voice catalogs and the four supported Alexa locales remain unchanged.
   - Agent output, driver errors, and Alexa speech are not CLI UI and retain their current behavior.

2. **Clean CLI Break:**
   - The npm package is **`aata-agents`**.
   - The primary executable is **`aata`**; also expose `aata-agents` so package-name-based `npx aata-agents ...` resolution is explicit.
   - Remove the old `any-agent-alexa` executable, the `init` command, and the standalone `set-pin` command. Do not keep compatibility aliases.
   - Keep `start` and `doctor`, replacing their command registration and tests only where required by the new shared services.
   - Internal package names (`@any-agent-alexa/core`, `drivers`, `alexa-skill`, and `bridge-server`) remain unchanged.

3. **No Automatic Amazon Changes:**
   - `aata` writes local configuration and generates a local ASK CLI v2 `skill-package` only.
   - It MUST NOT create, update, deploy, build, certify, or publish a skill in the user's Amazon account.
   - The user performs those steps manually in Alexa Developer Console. The CLI must print exact, contextual instructions, including the official console URL, files to paste, endpoint, Save/Build Model steps, and testing steps.
   - Changing an invocation name or enabled locale locally always prints a reminder that the corresponding remote model must be updated manually.

4. **Manual Tunnel and Daemon Lifecycle:**
   - Do not install Tailscale/Cloudflare, start a tunnel automatically, manage their processes, or automatically start the long-running daemon.
   - Setup prints the appropriate commands and waits only during the explicit pairing phase.
   - Configuration commands do not hot-reload the daemon. If configuration changes, print `Restart 'aata start' for the changes to take effect.`

5. **Supported Locales Only:**
   - Locale commands enable/disable existing supported locales: `es-ES`, `es-MX`, `es-US`, and `en-US`.
   - They do not create new translations or arbitrary locales.
   - `enabledLocales` controls generated skill-package contents; it is not an Alexa request allowlist and does not remove existing hierarchical voice-catalog fallback.

6. **Typed Management Commands, Not Generic Mutation:**
   - Do not expose a general `aata config set key=value` interface for nested configuration.
   - Use typed commands for agents, workspaces, locales, security, and invocation names, all validated through `BridgeConfigSchema` and driver schemas.
   - `aata config show` is redacted by default; no command in this iteration may print raw secrets.

7. **Setup Is Re-Runnable and Resumable:**
   - Running `aata setup` against an existing valid config presents current choices as defaults and proposes only the requested reconciliation.
   - A first run can generate local settings before the Alexa `applicationId` and `userId` exist. It stores a separate setup-state file, prints manual console steps, and resumes with `aata setup --resume`.
   - Do not weaken final `BridgeConfigSchema` requirements: a runnable `config.json` still requires a non-empty `applicationId` and at least one `allowedUserIds` entry.

8. **Fail-Closed Pairing:**
   - Pairing never disables Alexa signature/timestamp verification, `applicationId` verification, or allowlist enforcement. The pairing-only listener also rejects every skill request until local confirmation.
   - A candidate `userId` is accepted only from a cryptographically valid request for the expected `applicationId`, and is added only after local user confirmation.
   - There is no first-user allow-all mode and no automatic enrollment based solely on receiving a request.

9. **No Legacy Runtime Cleanup Beyond the Prerequisites:**
   - Issues #20–#23 are completed before this implementation begins.
   - Do not remove Alexa `Signature` fallback, SQLite migrations, OpenCode 1.x support, `session/load`, or historical reviews as part of this refactor.

---

## 2. Final Command Surface

All commands accept the global config option where meaningful:

```text
-c, --config <path>    Override ~/.any-agent-alexa/config.json
```

Structured-output and confirmation flags are documented in §11.

### 2.1 Runtime and Onboarding

```text
aata setup
aata setup --resume
aata start [--port <n>] [--local-port <n>]
aata doctor [--json]
```

- `setup` replaces `init` and owns first-run and reconciliation workflows.
- `start` retains its existing listener behavior and overrides.
- `doctor` retains read-only diagnostics and uses the same redacted config-reading conventions.

### 2.2 Agent Management

```text
aata agents list [--json]
aata agents add [driver]
aata agents configure <agentId>
aata agents remove <agentId> [--yes]
aata agents default <agentId>
```

- `add`/`configure` work interactively by default and support explicit flags for automation.
- `list` shows id, driver, display name, aliases, enabled/default state, and effective security mode; never prints `driverConfig` secrets.
- `remove` refuses to remove the last enabled agent or an agent referenced by `defaults.agentId` or any `workspace.defaultAgentId`. The error tells the user to select a new default first; no hidden cascade occurs.
- `default` requires an existing enabled agent and updates `defaults.agentId`.

### 2.3 Workspace Management

```text
aata workspaces list [--json]
aata workspaces add [workspaceId]
aata workspaces configure <workspaceId>
aata workspaces remove <workspaceId> [--yes]
aata workspaces default <workspaceId>
```

- Workspace fields: id, path, displayName, aliases, defaultAgentId, and per-agent `securityModeOverrides`.
- A configured path must be a directory before a run can use it.
- If the path does not exist, interactive setup/add offers to create an **empty directory**. Non-interactive creation requires `--create-directory`. No source files or project scaffolding are generated.
- `remove` refuses to remove `defaults.workspaceId`; it does not silently change the active default.
- `default` requires an existing workspace and updates `defaults.workspaceId`.

### 2.4 Locale Management

```text
aata locales list [--json]
aata locales enable <locale>
aata locales disable <locale>
aata locales default <locale>
```

- `enable` adds a supported locale if absent and regenerates the skill package.
- `disable` refuses to disable the current `defaultLocale` unless another default is selected in the same interactive flow or supplied with `--default <locale>`.
- `default` enables the locale if necessary, sets `alexa.defaultLocale`, and regenerates the package.
- Every mutation prints the manual Alexa update reminder from §10.4.

### 2.5 Security and PIN Management

```text
aata security show [--json]
aata security mode --agent <agentId> [--workspace <workspaceId>] --mode <read-only|confirm-write|auto>
aata security pin [--pin <digits>]
aata security pin --clear [--yes]
```

- `show` displays the resolved effective mode and its source (`workspace override`, `agent`, or `global default`) for every agent/workspace combination. It never displays the PIN, hashes, tokens, passwords, API keys, or authorization headers.
- `mode` without `--workspace` writes `agents.<id>.securityMode`; with `--workspace`, it writes `workspaces.<id>.securityModeOverrides.<agentId>`.
- Selecting `confirm-write` requires a configured PIN. If none exists, interactive flow immediately offers `aata security pin`; non-interactive flow fails with an actionable error unless a valid `--pin` is supplied in the same invocation.
- Selecting `auto` requires an explicit warning confirmation interactively or `--yes` non-interactively.
- `security pin` uses a masked prompt twice, compares both entries, accepts exactly four ASCII digits, and stores only the salted scrypt hash/salt. It never logs the raw PIN.
- `--pin` is supported for automation but the interactive masked flow is the recommended human path. Shell history is the caller's responsibility; do not print a warning containing the supplied PIN.

### 2.6 Invocation Name Management

```text
aata invocation show [--json]
aata invocation set --locale <locale> <phrase...>
aata invocation reset --locale <locale> [--yes]
```

- `set` validates and stores an override in `alexa.invocationNames.<locale>`.
- The locale must already be enabled; otherwise fail with `Run 'aata locales enable <locale>' first.`
- `reset` removes the override and restores the default invocation name for that locale.
- Both operations regenerate the package and print the manual JSON Editor/Save/Build instructions for that locale.

### 2.7 Configuration Inspection

```text
aata config path
aata config show [--json]
```

- `path` prints the resolved config path.
- `show` prints a redacted effective config, including defaults resolved by the schema. Secret values and authorization headers are replaced with `"<redacted>"`; `allowedUserIds` is represented by count in human plans, though the IDs themselves are not secrets.
- No `--show-secrets` option is implemented.

---

## 3. Package and Module Changes

```text
packages/
├── core/
│   └── src/
│       ├── config/index.ts                 # Alexa locale/invocation/endpoint extensions + helpers
│       └── config/alexa.ts                 # NEW: invocation/endpoint validation + defaults
├── alexa-skill/
│   ├── src/
│   │   ├── verifier.ts                     # Return known userId on allowlist rejection
│   │   ├── skill-package.ts                # NEW: SkillPackageProjector
│   │   └── skill-package-path.ts           # Existing immutable template locator
│   └── skill-package/                      # Remains immutable bundled templates
├── bridge-server/
│   └── src/
│       ├── app.ts                          # Existing normal bridge remains separate
│       └── pairing.ts                    # NEW: explicit pairing-only listener
└── cli/
    ├── package.json                        # aata-agents + bins + public publish metadata
    └── src/
        ├── index.ts                        # New command tree, aata version/help
        ├── catalog/
        │   ├── agents.ts                   # Driver templates and prompt metadata
        │   └── locales.ts                  # Supported locale metadata
        ├── commands/
        │   ├── setup.ts
        │   ├── start.ts
        │   ├── doctor.ts
        │   ├── agents.ts
        │   ├── workspaces.ts
        │   ├── locales.ts
        │   ├── security.ts
        │   ├── invocation.ts
        │   └── config.ts
        ├── config/
        │   ├── store.ts                    # Raw load/save, validation, conflict detection
        │   ├── transaction.ts              # Plan/apply/backup/rollback coordinator
        │   ├── redact.ts                   # Recursive secret redaction
        │   └── setup-state.ts              # Resumable setup schema and persistence
        ├── setup/
        │   ├── planner.ts                  # Build desired state and action plan
        │   ├── prompts.ts                  # English-only interactive journey
        │   ├── pairing.ts                  # Resume/pairing orchestration
        │   └── next-steps.ts               # Contextual English console/tunnel/test guides
        └── ui/
            ├── clack.ts                    # @clack/prompts adapters and test injection
            └── output.ts                   # stderr UI / stdout JSON handling
```

The existing strict DAG remains valid:

- `core` has no CLI or Alexa-skill dependencies.
- `alexa-skill` owns templates/projection and Alexa verification.
- `bridge-server` owns the pairing HTTP listener.
- `cli` composes all services and is the only owner of interactive prompts.

New direct runtime dependencies are limited to the CLI unless a package already owns the dependency:

- `@clack/prompts` for interactive select/multiselect/confirm/text/password prompts.
- `zod` as a direct CLI dependency for setup-state schemas (it is already used elsewhere in the monorepo).

---

## 4. Bridge Configuration Extensions

Keep `version: 1`; the additions are backward-compatible and require no SQLite migration.

### 4.1 New `alexa` Fields

Add to `AlexaConfigSchema`:

```ts
export const SupportedLocaleListSchema = z
  .array(SupportedLocaleSchema)
  .min(1)
  .refine((locales) => new Set(locales).size === locales.length, {
    message: "enabledLocales must not contain duplicates",
  });

export const InvocationNameSchema = z
  .string()
  .trim()
  .min(3)
  .max(50)
  .superRefine(validateInvocationName);

export const InvocationNamesSchema = z
  .object({
    "es-ES": InvocationNameSchema.optional(),
    "es-MX": InvocationNameSchema.optional(),
    "es-US": InvocationNameSchema.optional(),
    "en-US": InvocationNameSchema.optional(),
  })
  .default({});

export const AlexaEndpointUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" ||
        url.search !== "" || url.hash !== "" || url.pathname.replace(/\/$/, "") !== "/alexa") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "endpointUrl must be an HTTPS URL ending in /alexa, without credentials, query, or fragment",
      });
    }
  });
```

Fields:

```ts
enabledLocales: SupportedLocaleListSchema.optional(),
invocationNames: InvocationNamesSchema,
endpointUrl: AlexaEndpointUrlSchema.optional(),
```

`enabledLocales` is optional so a current config remains valid. When present, a schema refinement requires:

- `enabledLocales` contains `defaultLocale`.
- Every `invocationNames` key belongs to `enabledLocales`.
- `enabledLocales` has no duplicates.

### 4.2 Helpers in `packages/core/src/config/alexa.ts`

```ts
export const DEFAULT_INVOCATION_NAMES: Readonly<Record<SupportedLocale, string>> = {
  "es-ES": "mi agente",
  "es-MX": "mi agente",
  "es-US": "mi agente",
  "en-US": "my agent",
};

export function enabledLocalesOf(config: BridgeConfig): SupportedLocale[];
export function invocationNameOf(config: BridgeConfig, locale: SupportedLocale): string;
export function defaultInvocationName(locale: SupportedLocale): string;
```

- `enabledLocalesOf` returns `config.alexa.enabledLocales ?? [config.alexa.defaultLocale]`.
- `invocationNameOf` returns an enabled override or `DEFAULT_INVOCATION_NAMES[locale]`.
- Setup writes `enabledLocales` explicitly so its generated package is deterministic.

### 4.3 Conservative Invocation Validation

Implement a conservative subset of Amazon's documented invocation rules for the four supported locales:

1. Trim, collapse consecutive whitespace to one space, and lowercase the phrase before storing it.
2. Require **2–6 whitespace-separated words** and 3–50 total characters. Do not implement brand/IP exceptions for one-word names.
3. Allow Unicode lower-case letters and single spaces. Allow an apostrophe only inside an `en-US` possessive word. Do not allow digits, URLs, slashes, emoji, or other punctuation.
4. Reject wake/reserved words anywhere in the phrase: `alexa`, `amazon`, `echo`, `skill`, `app`, `aplicación`, and `aplicacion`.
5. For a two-word phrase, reject if either word is a definite/indefinite article or a preposition from a documented conservative EN/ES list, including `the`, `a`, `an`, `el`, `la`, `los`, `las`, `un`, `una`, `unos`, `unas`, `a`, `al`, `de`, `del`, `en`, `para`, `por`, `con`, `to`, `for`, `from`, `in`, `on`, `of`, `by`, `with`.
6. `mi agente` and `my agent` remain valid defaults.

Validation errors are English and actionable, for example:

```text
Invocation names must contain 2 to 6 words using lowercase letters and spaces; "my coding agent" is a valid example.
```

Link the official rules in the specification/docs; the CLI is intentionally stricter rather than trying to certify every Amazon edge case:

`https://developer.amazon.com/en-US/docs/alexa/custom-skills/choose-the-invocation-name-for-a-custom-skill.html`

---

## 5. Safe Configuration Mutation and Planning

### 5.1 `ConfigStore`

`packages/cli/src/config/store.ts` centralizes all config access for setup and management commands:

```ts
interface LoadedConfigFile {
  path: string;
  exists: boolean;
  rawText: string;
  raw: Record<string, unknown>;
  sha256: string;
}

interface ConfigUpdateResult {
  config: BridgeConfig;
  changed: boolean;
  backupPath?: string;
}
```

Required behavior:

- Parse JSON only as a non-array object; report malformed/unreadable config before any write.
- Validate candidates with `parseConfig()` before publishing.
- Preserve unrelated supported fields; never rebuild a command's entire config from a small subset.
- Compare the file's current SHA-256 immediately before publishing with the loaded SHA-256. On mismatch, return `CONFIG_CONFLICT` and preserve the newer file.
- Refuse symbolic links for the config file and managed skill-package directory.
- Create a missing config parent with mode `0700` and files with `0600`.

### 5.2 Transaction Plan

Every mutation builds an explicit action plan before writing:

```ts
type ConfigAction =
  | { kind: "create_directory"; path: string }
  | { kind: "write_config"; path: string; beforeSha256?: string; afterSha256: string }
  | { kind: "write_skill_package"; path: string }
  | { kind: "write_setup_state"; path: string }
  | { kind: "delete_setup_state"; path: string };
```

The human plan shows action labels, target paths, and non-secret summaries. It never prints raw file contents or secrets.

Apply behavior:

1. Re-run preflight and conflict detection.
2. Create backups only when changes are approved.
3. Write config/setup-state via a temporary file in the same directory, `fsync` where practical, `chmod 0600`, and atomic rename.
4. Generate the skill package into a staging sibling directory and publish it with backup/rollback.
5. Verify by reloading/parsing the config and reparsing every generated JSON file.
6. On failure, restore prior config/package from backups and report the recovery path. Do not report success.

Backup names use a Windows-safe UTC timestamp:

```text
config.json.backup-20261203T153000000Z
skill-package.backup-20261203T153000000Z
```

A dry run performs no writes, backups, directory creation, setup-state deletion, or pairing.

### 5.3 Redaction

`redact.ts` recursively redacts at least keys matching (case-insensitive):

```text
pin, pinHash, pinSalt, password, apiKey, bearerToken, accessToken,
refreshToken, token, secret, authorization, headers
```

Additional behavior:

- Never include raw PIN prompts, PIN hashes, or request access tokens in logs.
- Plans show counts/field names rather than secret values.
- Structured output applies the same redaction; there is no unredacted JSON mode.

### 5.4 Resumable Setup State

Use a separate file:

```text
~/.any-agent-alexa/setup.json
```

It is not a runnable bridge config and is never loaded by `aata start`.

Minimum schema:

```ts
interface SetupState {
  version: 1;
  stage: "local_ready" | "console_ready" | "pairing";
  draft: Record<string, unknown>;
  applicationId?: string;
  allowedUserIds: string[];
  createdAt: string;
  updatedAt: string;
}
```

Rules:

- `draft` contains local choices and may lack final Alexa IDs, so it is validated only by the setup-state schema until final assembly.
- It never contains a raw PIN; only the normal hash/salt produced by `hashPin()` is allowed.
- File mode is `0600`; malformed setup state fails without writes.
- On resume, assemble `draft + applicationId + allowedUserIds` and validate the complete result with `parseConfig()` only after both an `applicationId` and at least one `allowedUserIds` entry exist. Before that point, validate only the setup-state schema and expected `applicationId`; never use a placeholder user to make the final config validate.
- After the final config and package verify successfully, delete setup state. A subsequent `aata setup` starts from the valid config instead.

---

## 6. Alexa Skill Package Projection

Implement `SkillPackageProjector` in `packages/alexa-skill/src/skill-package.ts`.

```ts
interface SkillPackageSettings {
  enabledLocales: SupportedLocale[];
  defaultLocale: SupportedLocale;
  invocationNames: Partial<Record<SupportedLocale, string>>;
  endpointUrl?: string;
}

interface SkillPackageProjectionOptions {
  settings: SkillPackageSettings;
  outputDir: string;
  templateDir?: string; // Defaults to getSkillPackageDir()
}
```

The projector accepts settings rather than a full `BridgeConfig`, so the initial setup phase can generate a package before Alexa IDs exist.

### Required Projection

1. Read bundled templates as immutable JSON; never edit files under `packages/alexa-skill/skill-package` at runtime.
2. Copy/produce `skill.json` and only the enabled files under `interactionModels/custom/`.
3. In every enabled interaction model, set:
   ```text
   interactionModel.languageModel.invocationName
   ```
   using the override or default.
4. In `skill.json`:
   - Filter `publishingInformation.locales` to enabled locales.
   - Preserve unrelated metadata fields.
   - Set `apis.custom.endpoint.uri` to `endpointUrl` or keep `https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa` when unknown.
   - Update the first localized `examplePhrases` entry to use the invocation (`Alexa, abre <invocation>` for Spanish locales; `Alexa, open <invocation>` for `en-US`). Preserve the other example entries.
5. Remove stale locale model files from the managed output when a locale is disabled.
6. Parse every output JSON after generation and retain existing structural interaction-model invariants.

The generated output directory is AATA-managed. Existing output is backed up before replacement; manual edits inside it are not a source of truth and are overwritten only after the plan is approved.

---

## 7. Typed Command Implementation Rules

### 7.1 Agent Catalog

Move and expand the current `init` templates into `packages/cli/src/catalog/agents.ts`. Each driver definition supplies:

- Driver kind and display name.
- Default id/aliases.
- Default `driverConfig`.
- Interactive fields (label, default, required/optional, secret flag).
- Explicit non-interactive flags for required fields.

Minimum templates:

| Driver | Required/important configuration |
|---|---|
| `claude-code` | Defaults remain valid; optional command/model fields supported by the existing driver schema. |
| `opencode` | `opencodeBinary` (default `opencode`), `baseUrl`, `version: auto`, `transport: auto`; optional auth uses secret-aware prompts. |
| `codex` | `command` (default `codex`), optional model/profile/writeSandbox. |
| `hermes` | `hermesBinary` (default `hermes`), `transport: acp` by default; optional HTTP settings when selected. |
| `http-agent` | Required `baseUrl`; `mode: webhook` by default; optional bearer token env/path/model. |
| `acp` | Required `command`; optional args/env/MCP settings through explicit advanced flags. |
| `generic-cli` | Required `command`; `argsTemplate` supplied as repeated `--arg` values or a JSON array. Voice prompts are never placed in a shell string. |

After every add/configure, parse the complete config and the affected driver config. Unknown keys are not silently converted into another driver.

### 7.2 Workspace Rules

- Validate IDs against `^[a-z0-9][a-z0-9._-]*$` after normalizing a user-entered slug.
- Aliases are trimmed, deduplicated, and may include multiple spoken words.
- `defaultAgentId`, when set, must reference an enabled agent.
- Path creation is a separate plan action and requires approval; the config is not written if directory creation fails.
- No absolute path is included in spoken output as a result of these commands; existing voice formatting/security behavior remains unchanged.

### 7.3 Security Rules

- Use `resolveEffectiveSecurityMode()` for all displayed effective modes.
- `security show` also indicates the source by checking workspace override → agent → defaults in that order.
- Never modify policy resolution or driver enforcement as part of the CLI refactor.
- PIN changes affect future confirmations only; they do not cancel/restart jobs or mutate the running daemon.

### 7.4 Locale and Invocation Rules

- All locale/invocation commands use the same transaction to update config and regenerate the package.
- Disabling a locale removes only its generated model and manifest entry; it does not delete voice catalogs or fixtures from the repository/package templates.
- Invocation names are stored normalized (trimmed, collapsed spaces, lowercase).

---

## 8. Guided Setup Journey

All text in this section is normative English UI. The exact wording may be refined, but meaning and ordering are required.

### 8.1 Preflight

1. Resolve config and setup-state paths.
2. Detect a valid existing config, resumable setup state, supported agent binaries, existing workspaces, and the selected tunnel endpoint if available.
3. Existing configured agents/locales are selected by default. Newly detected agents are shown but not silently selected.
4. Invalid existing config/setup-state blocks the transaction before any writes.
5. Display `AATA setup` and a short explanation that local changes are reviewed before apply and Amazon changes remain manual.

### 8.2 Local Choice Phase

For a new setup, prompt in this order:

1. **Locales:** multiselect supported locales; default `es-ES` unless an existing default exists. Require at least one.
2. **Default locale:** choose among selected locales.
3. **Agents:** multiselect supported drivers; require at least one enabled agent for a ready setup.
4. **Per-agent configuration:** show only fields for selected drivers, preserving existing values as defaults.
5. **Default agent:** choose among selected enabled agents.
6. **Workspaces:** allow zero or more. For each, collect id/path/displayName/aliases/defaultAgentId. Offer empty-directory creation when needed.
7. **Security:** present:
   - `read-only` — safe default; reads/search/analysis work, writes and terminal execution are blocked and no PIN is requested.
   - `confirm-write` — asks for a PIN before jobs on the selected agent/workspace; immediately configure a masked PIN if needed.
   - `auto` — allows writes without a PIN; requires an explicit warning confirmation.
8. **Invocation names:** for every enabled locale, default to `mi agente`/`my agent` and allow a validated custom phrase.
9. **Endpoint:** ask for the public HTTPS `/alexa` URL when known; otherwise retain the placeholder and explain that it is required before pairing/testing.
10. **Alexa IDs:** if the user already knows them, allow `applicationId` and one or more `userId` values to be supplied and skip the resumable phase.

For an existing valid config, show a summary and allow section selection (`Locales`, `Agents`, `Workspaces`, `Security`, `Invocation`, `Endpoint`, `Alexa identity`) rather than forcing every question again.

### 8.3 Review and Apply

Show an English plan with:

- Config/setup-state path.
- Selected agents/workspaces/locales and defaults.
- Security modes (never the PIN/hash).
- Invocation names and endpoint.
- Directories to create.
- Skill-package output path.
- Whether Amazon steps and pairing remain.

Require `Apply these changes?` before local writes unless an allowed non-interactive `--yes` flow is active. Ctrl-C or declining produces `Setup cancelled. No changes were made.` and exit code 0.

### 8.4 Branching After Local Apply

- **Complete IDs already supplied:** validate final config, run doctor, print final start/test instructions, and finish.
- **Missing `applicationId` or `userId`:** persist setup state, generate the package, print the manual console instructions in §10.2, and finish with:
  ```text
  When you finish the Alexa Developer Console steps, run: aata setup --resume
  ```

---

## 9. Resume and Fail-Closed Pairing

### 9.1 Resume

`aata setup --resume`:

1. Loads and validates setup state. If absent, exits 1 with `No resumable setup was found. Run 'aata setup' first.`
2. If `applicationId` is missing, asks the user to paste the Skill ID from the developer console.
3. If at least one confirmed `userId` exists, finalizes without pairing.
4. If `--user-id` is supplied, treats it as explicit user-provided identity and does not start a pairing listener.
5. Otherwise requires an interactive terminal, an `applicationId`, and an HTTPS `endpointUrl` before starting pairing.

Non-interactive resume without a known user ID exits 1 with `PAIRING_REQUIRED` and prints the required interactive resume command.

### 9.2 Verifier Result Change

Update `AskSdkAlexaVerifier` so a known `userId` is also returned on allowlist rejection:

```ts
return {
  ok: false,
  statusCode: 403,
  reason: "userId is not allowed",
  userId,
  applicationId: this.options.applicationId,
};
```

Normal bridge behavior remains unchanged: the request is rejected and normal logs do not add the full user ID.

### 9.3 Pairing-Only Listener

Implement `createPairingServer()` in `packages/bridge-server/src/pairing.ts`:

- Uses the same raw-body handling and `AskSdkAlexaVerifier` as the normal public app.
- Exposes only `GET /healthz` and `POST /alexa`; no admin API, jobs, drivers, SQLite, or skill invocation.
- Configures the verifier with the expected `applicationId` and a random one-time sentinel allowlist entry.
- A request reaches the candidate callback only when signature/timestamp and `applicationId` checks pass and the only remaining rejection is the unknown user allowlist.
- Always responds `403` with `{ "error": "pairing_required" }` to skill requests during pairing. It never executes the agent.
- Returns a candidate object `{ userId, applicationId, requestId? }` to setup.

### 9.4 Candidate Confirmation

Setup prints:

```text
A verified Alexa request was received for Skill ID <applicationId>.
Alexa user ID: <userId>
Allow this user in config.json? [y/N]
```

- Default is No.
- On No, do not add the ID; allow another attempt or cancel.
- On Yes, add the ID to `allowedUserIds`, close the listener, validate/publish the final config and package, run doctor, and delete setup state after success.
- Ctrl-C/timeout closes the listener and preserves setup state for another resume; it does not write final config or add the candidate.
- Pairing never sets `devBypassSignature: true` and never leaves a pairing listener running after setup exits.

### 9.5 Existing IDs Fast Path

Users who already know their IDs can finish in one run:

```bash
aata setup \
  --application-id amzn1.ask.skill.XXXX \
  --user-id amzn1.ask.account.XXXX \
  --yes --json
```

Repeat `--user-id` to allow multiple known accounts. Non-interactive completion still requires all other local choices to come from an existing config, setup state, or explicit scope flags.

---

## 10. Required Manual Completion UX

### 10.1 Output Rules

- All instructions are in English.
- Use the actual selected locales, invocation names, resolved paths, and endpoint.
- State clearly whether AATA has modified only local files and has not changed the user's Amazon account.
- Do not claim the Echo works until the user has started the normal bridge, exposed the webhook, built the remote model, and tested it.

### 10.2 Initial Manual Alexa Developer Console Instructions

When setup state reaches `local_ready`, print the equivalent of:

```text
NEXT STEPS — MANUAL ALEXA SKILL SETUP

AATA has generated local files only. It has not created or updated a skill in
your Amazon account.

1. Open Alexa Developer Console:
   https://developer.amazon.com/alexa/console/ask

2. Choose Create Skill and configure:
   - Model: Custom
   - Hosting: Provision your own
   - Primary locale: <defaultLocale>

3. For each enabled locale below:
   - Add/select the locale in Language Settings.
   - Open CUSTOM → Interaction Model → JSON Editor.
   - Paste the contents of the listed file.
   - Choose Save Model, then Build Model.

   <locale> / invocation "<invocationName>":
   <absolute-path-to-skill-package>/interactionModels/custom/<locale>.json

   The JSON already contains your invocation name; you do not need to enter it
   separately.

4. Open Build → Endpoint → HTTPS and enter:
   <endpointUrl or instructions to replace the placeholder>

   Select the certificate option matching your trusted/wildcard tunnel
   certificate.

5. Keep the generated package at:
   <absolute-path-to-skill-package>

6. When these steps are complete, run:
   aata setup --resume
```

### 10.3 Final Start and Echo Test Instructions

After final config/pairing succeeds:

```text
AATA is configured locally.

1. Start the bridge:
   aata start

2. In a separate terminal, expose only the webhook. For example:
   tailscale funnel 3456

   Cloudflare alternative:
   cloudflared tunnel --url http://127.0.0.1:3456

3. Keep the local admin API private; do not expose port 3457.

4. In Alexa Developer Console, open Test and select Development.

5. Test in the simulator or on an Echo registered to the same Amazon developer
   account:
   "Alexa, open <en-US invocation>"
   "Alexa, abre <Spanish invocation>"

If the model or endpoint changed, save/build the model again before testing.
```

### 10.4 Subsequent Locale/Invocation Changes

Every locale/invocation mutation ends with:

```text
The local skill package was updated, but Amazon has not been changed.
In Alexa Developer Console, open the affected locale(s), paste the updated JSON
in CUSTOM → Interaction Model → JSON Editor, then choose Save Model and Build Model.
Restart 'aata start' if the bridge is already running.
```

---

## 11. Interactive, Automation, and Output Contracts

### 11.1 Interactive Detection

Interactive prompts are enabled only when:

- No `--yes`, `--dry-run`, or `--json` is present.
- `stdin`, `stdout`, and `stderr` are all TTYs.

Otherwise the command is non-interactive and must not wait for input.

Prompt UI and human progress go to **stderr**. Stdout is reserved for structured output and explicitly human-readable simple command output where no pipeline contract exists.

Support:

- `NO_COLOR=1` to disable color.
- `--accessible` to use sequential vertically rendered prompts instead of cursor-heavy multiselect UI.
- `@clack/prompts` `password()` for PIN entry.

### 11.2 Common Flags

- `--dry-run`: return the resolved plan without applying any change.
- `--json`: structured redacted result; never implicitly approves.
- `--yes`: approves only the resolved scope; does not mean select-all.
- `--accessible`: accessible interactive rendering.

For a fresh setup, `--yes` without an existing config/setup-state requires explicit agent and locale scope. For an existing setup, no-new-resource reconciliation is allowed; newly detected agents/locales are never selected implicitly.

### 11.3 Result Status and Exit Codes

```ts
type SetupStatus =
  | "ready"
  | "planned"
  | "cancelled"
  | "needs_confirmation"
  | "needs_alexa_setup"
  | "pairing_required";
```

- `0`: `ready`, `planned`, user `cancelled`, or a successful management mutation.
- `1`: validation failure, conflict, `needs_confirmation`, `needs_alexa_setup` in non-interactive mode, `pairing_required` in non-interactive mode, or any write/healthcheck failure.

JSON results use a stable envelope:

```ts
{
  status: SetupStatus | "updated" | "error";
  actions: ConfigAction[];
  changed: boolean;
  configPath: string;
  skillPackagePath?: string;
  backupPaths?: string[];
  nextSteps?: string[];
  error?: { code: string; message: string };
}
```

The envelope and action summaries are always redacted.

---

## 12. npm Distribution and Release Requirements

### 12.1 Package Metadata

For `packages/cli/package.json`:

```json
{
  "name": "aata-agents",
  "bin": {
    "aata": "./dist/index.js",
    "aata-agents": "./dist/index.js"
  },
  "publishConfig": {
    "access": "public"
  }
}
```

- Remove the `any-agent-alexa` bin entry.
- Keep `files: ["dist"]` for the CLI.
- Keep `files: ["dist", "skill-package"]` for `alexa-skill`.
- Add `publishConfig.access: public` to every internal scoped runtime package.
- Keep the repository root private.

### 12.2 Workspace Dependencies

This refactor uses pnpm's normal recursive publish flow; it does not introduce a bundler.

- Keep runtime dependencies declared in the package that owns them.
- Before release, update all internal package versions consistently and publish in dependency order with pnpm recursive publish so `workspace:*` entries are rewritten to publishable versions.
- No package tarball may contain `workspace:*` in its published dependency metadata.
- Do not run `npm publish` for the CLI alone: its internal runtime packages must be available publicly first/together.

### 12.3 Release Verification

Before publishing:

```bash
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm --recursive pack --pack-destination ./artifacts/packs
```

Inspect every generated tarball's `package.json` for no `workspace:*` and verify the `aata-agents` tarball includes both bins and `alexa-skill` includes all templates.

After the first public release, perform a clean-network smoke test outside the repository:

```bash
npx -y aata-agents@latest --help
npx -y aata-agents@latest setup --dry-run --json
npm install --global aata-agents
aata --version
```

No automatic npm publication is required by this spec; publishing remains an explicit maintainer action.

---

## 13. Tests and Offline Verification

### 13.1 Core Config Tests

- Existing version-1 configs without the new fields remain valid.
- Enabled-locale fallback equals `[defaultLocale]`.
- Duplicate locales and a default outside `enabledLocales` are rejected.
- Overrides for disabled locales are rejected.
- Invocation defaults and custom overrides resolve correctly.
- Valid examples such as `mi agente`, `my agent`, and `mi equipo de código` pass.
- One-word names, wake words, reserved words, digits, punctuation, banned article/preposition combinations, and overlength names fail with English errors.
- Endpoint URL accepts only HTTPS URLs ending `/alexa` and rejects HTTP, credentials, query, and fragments.

### 13.2 Skill Projection Tests

- Enabled locales are the only locales in `skill.json` and `interactionModels/custom/`.
- Invocation names and example phrases match every selected locale.
- Endpoint substitution and placeholder preservation work.
- Disabled locale models are removed from managed output.
- Unrelated manifest/model fields are preserved.
- Every generated interaction model retains the existing buildable structural checks.
- Existing output is backed up before replacement and malformed generated JSON fails verification.

### 13.3 Config Transaction Tests

Using only temporary directories:

- Dry run makes zero filesystem changes.
- Config writes validate, preserve unrelated settings, use `0600`, and reload correctly.
- Existing files are backed up before updates.
- A SHA-256 conflict produces `CONFIG_CONFLICT` without overwriting either file.
- Invalid candidate config causes no publication.
- Skill-package staging/rollback restores the previous package on injected failure.
- Symlink targets are refused.
- Redaction covers secrets recursively, including headers and nested driver config.

### 13.4 Command Tests

Replace old `init`/`set-pin` expectations with tests for:

- `aata` and `aata-agents` bins and the new command tree.
- Agent add/configure/list/default/remove, including required per-driver fields and secret redaction.
- Workspace add/configure/default/remove and optional directory creation.
- Locale enable/disable/default constraints and package regeneration.
- Security mode scope, `auto` confirmation, PIN set/clear, and `confirm-write` without PIN rejection.
- Invocation set/reset and disabled-locale rejection.
- Config path/show redaction.
- Every new prompt/error/next-step string is English; no Spanish CLI wizard labels are introduced.

### 13.5 Setup Journey Tests

With an injected prompt adapter and temporary paths:

- Fresh interactive setup collects local choices, shows a plan, and writes only after approval.
- Decline/Ctrl-C produces no changes and exit code 0.
- Re-running setup preserves existing selections and does not select newly detected resources implicitly.
- Missing Alexa IDs writes resumable setup state and prints locale-specific console instructions.
- `--resume` without state fails actionably.
- Known-ID flow completes without starting a listener.
- Dry-run/JSON/yes/accessible/NO_COLOR behavior follows §11.
- Setup-state deletion happens only after final verification.

### 13.6 Pairing Tests

- Invalid signature/timestamp never produces a candidate.
- Wrong `applicationId` never produces a candidate.
- A verified request for the expected application with an unknown user produces exactly one candidate and still receives HTTP 403.
- Rejecting a candidate does not modify `allowedUserIds`.
- Accepting adds only the confirmed user and writes valid final config.
- Cancel/timeout closes the listener and preserves setup state.
- No driver, job, SQLite, or skill invocation is constructed by the pairing listener.
- The production verifier still rejects unlisted users and does not enable pairing behavior.

### 13.7 Packaging and Documentation Tests

- Package name is `aata-agents`; bins are exactly `aata` and `aata-agents` with no `any-agent-alexa` entry.
- Publish metadata is public for all required packages and packed manifests contain no `workspace:*`.
- README and AGENTS describe the new CLI, English wizard, local/manual boundary, resume flow, and restart requirements.
- No current documentation instructs users to run removed `init`, `set-pin`, or `any-agent-alexa` commands (historical specs/reviews may remain marked historical).

---

## 14. Implementation Sequence

Implement in independently verifiable milestones:

1. **Prerequisites:** close #20–#23 and rebase onto the cleaned baseline.
2. **Config and Projection:** add schema helpers, invocation/endpoint validation, and `SkillPackageProjector` with tests.
3. **Mutation Foundation:** implement redaction, `ConfigStore`, action plans, backups/conflicts/rollback, and setup-state persistence.
4. **CLI Identity and Typed Commands:** rename the package/bins, remove old commands, and implement agents/workspaces/locales/security/invocation/config commands.
5. **Guided Local Setup:** implement the English wizard, review/apply journey, dry-run/JSON/accessible modes, and contextual console instructions.
6. **Resume and Pairing:** implement verifier result propagation, pairing-only server, candidate confirmation, finalization, and cleanup.
7. **Distribution and Documentation:** publish metadata, pack verification, README/AGENTS updates, and release smoke checklist.
8. **Full Verification:** run the complete offline suite and then perform the manual first-run Echo checklist below.

Do not implement the pairing listener before the safe transaction and final config validation exist.

---

## 15. Manual End-to-End Acceptance Checklist

This checklist is performed once with a real Amazon developer account after offline tests pass; it is not part of CI:

1. From a clean temporary AATA home, run `aata setup` and select at least one Spanish and one English locale, one agent, one workspace, and `confirm-write` with a new PIN.
2. Verify the wizard is entirely English, the plan hides the PIN/secrets, and local files match the reviewed choices.
3. Follow the printed console URL and create a Custom / Provision-your-own skill manually.
4. Paste each generated model, verify the custom invocation is present, and Save/Build every locale.
5. Configure the printed HTTPS `/alexa` endpoint and correct certificate option.
6. Run `aata setup --resume`, verify that an invalid/unexpected request cannot enroll a user, then make a valid request and confirm the displayed Alexa user ID locally.
7. Start `aata start` and the selected tunnel manually; verify only the public webhook is exposed.
8. Invoke the skill from the simulator and a real Echo using each configured invocation name.
9. Verify the selected security mode: read-only denial or PIN flow matches the setup choice, with no legacy behavior changed.
10. Run `aata invocation set` for one locale, confirm the local JSON changes, and verify the CLI clearly instructs the user to repeat the manual JSON Editor/Save/Build step.

---

## 16. Definition of Done

- [ ] The complete new CLI is English-only, including the wizard and next steps.
- [ ] `aata-agents` / `aata` packaging works with no old executable or command aliases.
- [ ] All approved typed management commands work without manual JSON editing.
- [ ] Setup is interactive, reviewed, re-runnable, resumable, and supports dry-run/JSON/yes/accessible flows.
- [ ] Config writes are validated, redacted in output, backed up, conflict-checked, and atomic/recoverable.
- [ ] Generated skill packages reflect enabled locales, invocation names, and endpoint while preserving template invariants.
- [ ] Missing Alexa IDs do not force an invalid runnable config or an allow-all pairing mode.
- [ ] Pairing accepts only a verified candidate after explicit local confirmation.
- [ ] Initial and final instructions explain every manual Amazon/tunnel/Echo step in English and never claim automatic remote deployment.
- [ ] Existing agent, PIN, policy, Alexa signature, and SQLite runtime semantics remain intact.
- [ ] `pnpm clean`, `pnpm build`, `pnpm typecheck`, and `pnpm test` pass offline.
- [ ] Package tarballs contain no `workspace:*` and the post-release `npx aata-agents` smoke checklist succeeds.
- [ ] The real-device checklist in §15 is recorded before the feature is declared complete.

---

## 17. Explicitly Out of Scope

- CLI localization into Spanish or any other non-English language.
- New Alexa languages/locales beyond the existing four.
- ASK CLI/SMAPI credentials, automatic skill deployment, remote model builds, certification, or publishing.
- Automatic Tailscale/Cloudflare installation or process management.
- Daemon hot reload, automatic restart, update, or uninstall commands.
- Generic `config set`, unredacted secret output, or arbitrary driver bypass flags.
- Voice-driven security-mode changes or changes to `read-only` / `confirm-write` / `auto` semantics.
- New Phase 3/4 notifications, `alexa-mcp`, relay, OAuth account linking, or Docker work.
