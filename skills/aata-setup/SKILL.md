---
name: aata-setup
description: Set up, resume, or reconfigure Any Agent to Alexa (AATA) through non-interactive `aata` CLI commands. Use when the user asks to install, configure, pair, update, or troubleshoot their Alexa-to-agent bridge without running the interactive setup wizard.
---

# AATA Setup

Guide a user through Any Agent to Alexa (AATA) first-run onboarding, resume, and
day-2 reconfiguration with composable, non-interactive `aata` CLI commands (or
`npx aata-agents` when running on Node.js `>= 22.13` without the standalone
binary). The CLI keeps local state in `config.json` or an in-progress
`setup.json` draft; never drive the interactive TTY wizard on the user's behalf.

## Operating Rules (Hard Constraints)

- Always pass `--json` to inspect structured output, and add `--config <path>`
  when the user uses a non-default config location.
- Never invoke the interactive `aata setup` wizard (the bare command without
  subcommands or required flags) from an agent shell. Use `setup status`,
  `setup init`, `setup pair`, typed commands, and `setup --resume` instead.
- **Never ask the user to paste secrets into chat:** no Amazon passwords,
  cookies, LWA refresh tokens, `~/.ask/cli_config`, or raw bearer tokens. For
  HTTP agents use `--bearer-token-env <ENV_VAR>` and let the user run
  `ask configure` or `alexacli auth` in their own terminal/browser.
- **Ask for explicit confirmation before:**
  1. Installing the standalone `aata` binary (`scripts/install.sh` or
     `scripts/install.ps1`) or external binaries (`npm install -g ask-cli`,
     `brew install buddyh/tap/alexacli`), or resetting an existing draft
     (`--force`).
  2. Running `aata skill deploy --yes` (it creates or updates a
     `development`-stage skill in the user's Amazon developer account).
  3. Enabling `auto` security mode (prefer recommending `read-only` or
     `confirm-write` with a 4-digit verbal PIN).
  4. Authorizing a captured Alexa `userId` (`aata setup --resume --user-id ...
     --yes` or `aata security users add ... --yes`).
- Remind the user to expose **only** the public webhook port (`3456`), never
  the loopback admin API (`3457`).

## Step-by-Step First-Run Playbook

All commands below use `aata`; replace `aata` with `npx aata-agents` if the user
chooses the Node.js `>= 22.13` fallback instead of installing the standalone
binary.

### Step 1 — CLI Check & Preflight

1. Check whether `aata` is already installed (`command -v aata` on macOS/Linux,
   `Get-Command aata` on Windows).
2. If `aata` is not installed yet, ask for confirmation before installing the
   recommended standalone native binary (verified via `SHA256SUMS.txt`):
   - **macOS (Apple Silicon) & Linux (`x64` / `arm64`):**
     ```bash
     curl -fsSL https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.sh | sh
     ```
   - **Windows (`x64` PowerShell):**
     ```powershell
     irm https://raw.githubusercontent.com/m1keeel/any-agent-to-alexa/main/scripts/install.ps1 | iex
     ```
   - On unsupported architectures (such as Intel macOS) or if the user prefers
     not to install the binary, use `npx aata-agents` (requires Node.js
     `>= 22.13`).
3. Run the read-only status command:

```bash
aata setup status --json
```

Verify `data.runtime.ok === true` — this passes for either Bun `>= 1.5`
(standalone binary) or Node.js `>= 22.13` with `node:sqlite` — then inspect
`data.state`, `data.detectedAgents`, `data.tunnel`, and `data.tools`.

### Step 2 — Short User Interview

Summarize what was detected and ask in one compact turn for:

- Preferred Alexa locale(s) (`es-ES`, `es-MX`, `es-US`, `en-US`) and an optional
  custom invocation name.
- Agents to enable (from detected agents plus any remote HTTP/ACP agents) and
  workspace directory paths.
- Security mode: `read-only`, `confirm-write` with a 4-digit verbal PIN, or
  `auto`.
- Alexa Skill deployment preference (`ask-cli` automated vs. the manual Alexa
  Developer Console) and whether they want optional Echo notifications and
  reverse control (`alexacli`).

### Step 3 — Local Draft & Customization

- If `data.state === "unconfigured"`, initialize a draft:

  ```bash
  aata setup init --agent <driver> --locale <locale> --yes --json
  ```

- Customize the draft with typed commands:

  ```bash
  aata agents add <driver> --yes --json
  aata agents configure <agentId> --yes --json
  aata workspaces add <id> --path <directory> --yes --json
  aata locales enable <locale> --yes --json
  aata invocation set --locale <locale> "<invocation name>" --yes --json
  aata security mode --agent <agentId> --mode <mode> --pin <4-digits> --yes --json
  aata security pin --pin <4-digits> --yes --json
  ```

### Step 4 — Public HTTPS Endpoint & Alexa Skill

Choose an endpoint that forwards only the public webhook port `3456`:

- Tailscale Funnel: use the detected `https://<magicdns>/alexa` suggestion with
  `--ssl-cert Trusted`.
- Cloudflare Tunnel: have the user run
  `cloudflared tunnel --url http://127.0.0.1:3456` and use the resulting URL
  ending in `/alexa` with `--ssl-cert Wildcard`.

**Path A — Automated `ask-cli` deployment:**

1. Verify authentication:

   ```bash
   aata skill auth --json
   ```

   If `ask-cli` is missing or unauthenticated, have the user install
   `ask-cli` (`npm install -g ask-cli`) and run `ask configure` themselves,
   answering `n` when it offers to link an AWS account.
2. To reuse or update an existing development-stage skill, list the available
   skills first and note the Skill ID to pass to `--skill-id`:

   ```bash
   aata skill list --json
   ```

   Pass `--vendor-id <vendorId>` when the account has multiple Amazon developer
   vendors.
3. Ask for explicit confirmation before changing their Amazon developer account.
4. Deploy:

   ```bash
   aata skill deploy --endpoint-url <url> --ssl-cert <type> --yes --json
   ```

   Add `--skill-id <skillId>` to update an existing development-stage skill
   instead of creating a new one.

**Path B — Manual Alexa Developer Console:**

1. Configure the local package:

   ```bash
   aata skill configure --endpoint-url <url> --ssl-cert <type> --yes --json
   ```

2. Give the user the exact generated `skill-package/` file paths to import in
   the Alexa Developer Console.
3. Collect the Skill ID (`amzn1.ask.skill....`) from the user and save it:

   ```bash
   aata skill configure --skill-id <skillId> --yes --json
   ```

### Step 5 — 2-Step Pairing

1. Confirm the tunnel forwards to port `3456` and that `aata start` is not
   occupying port `3456`.
2. Tell the user beforehand that Alexa/Echo will report an expected skill error
   (HTTP 403) while pairing.
3. Start the capture listener while the user triggers the skill from an Echo or
   the Alexa Developer Console simulator:

   ```bash
   aata setup pair --timeout 180 --json
   ```

4. Show the captured `userId` (and optional `deviceId`) to the user and ask for
   explicit confirmation before allowing it.
5. After confirmation, finalize setup:

   ```bash
   aata setup --resume --user-id <userId> --yes --json
   ```

### Step 6 — Optional Echo Outbound (`alexacli`)

If the user wants proactive announcements or `aata echo`:

1. Ask them to install `alexacli` and run `alexacli auth` in their own
   terminal/browser.
2. List available Echo devices:

   ```bash
   aata echo devices --json
   ```

3. Configure a device or announce mode:

   ```bash
   aata echo setup --device "<name>" --proactive --yes --json
   # or
   aata echo setup --announce --yes --json
   ```

4. If Step 5 captured a `deviceId`, bind it to an Echo:

   ```bash
   aata echo bind --ask-device-id <deviceId> --device "<name>" --yes --json
   ```

### Step 7 — Verify & Start

1. Run diagnostics and resolve any warnings or failures:

   ```bash
   aata doctor --json
   ```

   Verify `status === "ready"` and `data.ok === true`, then inspect
   `data.checks` for any `warn` or `fail` entries and resolve them before
   starting the bridge.

2. Give the user the exact start command:

   ```bash
   aata start
   ```

3. Give the tunnel command (`tailscale funnel 3456` or the `cloudflared` URL)
   and 2–3 sample voice phrases in the user's enabled locale(s).

   > **Post-setup voice usage tip:** share with the user that Alexa strips
   > the carrier phrase before the request reaches the bridge, so requests
   > should start with a neutral wrapper such as _"dile a Claude que revise
   > los tests"_, _"dime qué archivos hay"_, or _"ahora crea una lista de
   > tareas"_ (English: _"tell Claude to check the tests"_, _"tell me what
   > files exist"_, or _"now create a task list"_). Say _"no"_ to decline an
   > agent's closing follow-up question without starting a job, or _"salir"_
   > / _"cerrar"_ (English: _"stop"_ / _"close"_) to end the call.

## Day-2 Reconfiguration & Troubleshooting Cheatsheet

Restart `aata start` after configuration changes. Re-run
`aata setup status --json` when unsure which mode/state is active.

| Request | Command(s) |
| --- | --- |
| Add an agent | `aata agents add <driver> --yes --json` |
| Add a workspace | `aata workspaces add <id> --path <directory> --yes --json` |
| Change the default agent | `aata agents default <agentId> --yes --json` |
| Change the default locale | `aata locales default <locale> --yes --json` |
| Change the invocation name | `aata invocation set --locale <locale> "<name>" --yes --json` |
| Change security mode or PIN | `aata security mode --agent <id> --mode <mode> --yes --json`; `aata security pin --pin <4-digits> --yes --json` |
| Add another Alexa user | `aata security users add <userId> --yes --json` |
| Remove an Alexa user | `aata security users remove <userId> --yes --json` |
| List allowed Alexa users | `aata security users list --json` |
| Update endpoint, certificate, or Skill ID | `aata skill configure --endpoint-url <url> --ssl-cert <type> --skill-id <id> --yes --json` |
| List existing development-stage skills | `aata skill list --json` |
| Check remote skill drift | `npx aata-agents skill status --json` |
| Enable Echo outbound later | `npx aata-agents echo devices --json`, then `npx aata-agents echo setup --device "<name>" --proactive --yes --json` |
| Disable Echo outbound | `npx aata-agents echo setup --disable --yes --json` |
| Troubleshoot runtime or config | `npx aata-agents doctor --json` |
