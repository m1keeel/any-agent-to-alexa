---
name: aata-setup
description: Set up, resume, or reconfigure Any Agent to Alexa (AATA) through non-interactive `aata` CLI commands. Use when the user asks to install, configure, pair, update, or troubleshoot their Alexa-to-agent bridge without running the interactive setup wizard.
---

# AATA Setup

Guide a user through Any Agent to Alexa (AATA) first-run onboarding, resume, and
day-2 reconfiguration with composable, non-interactive `npx aata-agents` CLI
commands. The CLI keeps local state in `config.json` or an in-progress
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
  1. Running `aata skill deploy --yes` (it creates or updates a
     `development`-stage skill in the user's Amazon developer account).
  2. Enabling `auto` security mode (prefer recommending `read-only` or
     `confirm-write` with a 4-digit verbal PIN).
  3. Authorizing a captured Alexa `userId` (`aata setup --resume --user-id ...
     --yes` or `aata security users add ... --yes`).
  4. Installing external binaries (`npm install -g ask-cli`,
     `brew install buddyh/tap/alexacli`) or resetting an existing draft
     (`--force`).
- Remind the user to expose **only** the public webhook port (`3456`), never
  the loopback admin API (`3457`).

## Step-by-Step First-Run Playbook

### Step 1 — Preflight

Both the standalone `aata` binary and `npx aata-agents` (Node.js >= 22.13) are
supported; run the read-only status command with whichever is installed:

```bash
aata setup status --json
# or
npx aata-agents setup status --json
```

Verify `data.runtime.ok === true` — this passes for either Node.js >= 22.13 or
Bun >= 1.5 with `node:sqlite` — then inspect `data.state`,
`data.detectedAgents`, `data.tunnel`, and `data.tools`.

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
  npx aata-agents setup init --agent <driver> --locale <locale> --yes --json
  ```

- Customize the draft with typed commands:

  ```bash
  npx aata-agents agents add <driver> --yes --json
  npx aata-agents agents configure <agentId> --yes --json
  npx aata-agents workspaces add <id> --path <directory> --yes --json
  npx aata-agents locales enable <locale> --yes --json
  npx aata-agents invocation set --locale <locale> "<invocation name>" --yes --json
  npx aata-agents security mode --agent <agentId> --mode <mode> --pin <4-digits> --yes --json
  npx aata-agents security pin --pin <4-digits> --yes --json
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
   npx aata-agents skill auth --json
   ```

   If `ask-cli` is missing or unauthenticated, have the user install
   `ask-cli` (`npm install -g ask-cli`) and run `ask configure` themselves,
   answering `n` when it offers to link an AWS account.
2. To reuse or update an existing development-stage skill, list the available
   skills first and note the Skill ID to pass to `--skill-id`:

   ```bash
   npx aata-agents skill list --json
   ```

   Pass `--vendor-id <vendorId>` when the account has multiple Amazon developer
   vendors.
3. Ask for explicit confirmation before changing their Amazon developer account.
4. Deploy:

   ```bash
   npx aata-agents skill deploy --endpoint-url <url> --ssl-cert <type> --yes --json
   ```

   Add `--skill-id <skillId>` to update an existing development-stage skill
   instead of creating a new one.

**Path B — Manual Alexa Developer Console:**

1. Configure the local package:

   ```bash
   npx aata-agents skill configure --endpoint-url <url> --ssl-cert <type> --yes --json
   ```

2. Give the user the exact generated `skill-package/` file paths to import in
   the Alexa Developer Console.
3. Collect the Skill ID (`amzn1.ask.skill....`) from the user and save it:

   ```bash
   npx aata-agents skill configure --skill-id <skillId> --yes --json
   ```

### Step 5 — 2-Step Pairing

1. Confirm the tunnel forwards to port `3456` and that `aata start` is not
   occupying port `3456`.
2. Tell the user beforehand that Alexa/Echo will report an expected skill error
   (HTTP 403) while pairing.
3. Start the capture listener while the user triggers the skill from an Echo or
   the Alexa Developer Console simulator:

   ```bash
   npx aata-agents setup pair --timeout 180 --json
   ```

4. Show the captured `userId` (and optional `deviceId`) to the user and ask for
   explicit confirmation before allowing it.
5. After confirmation, finalize setup:

   ```bash
   npx aata-agents setup --resume --user-id <userId> --yes --json
   ```

### Step 6 — Optional Echo Outbound (`alexacli`)

If the user wants proactive announcements or `aata echo`:

1. Ask them to install `alexacli` and run `alexacli auth` in their own
   terminal/browser.
2. List available Echo devices:

   ```bash
   npx aata-agents echo devices --json
   ```

3. Configure a device or announce mode:

   ```bash
   npx aata-agents echo setup --device "<name>" --proactive --yes --json
   # or
   npx aata-agents echo setup --announce --yes --json
   ```

4. If Step 5 captured a `deviceId`, bind it to an Echo:

   ```bash
   npx aata-agents echo bind --ask-device-id <deviceId> --device "<name>" --yes --json
   ```

### Step 7 — Verify & Start

1. Run diagnostics and resolve any warnings or failures:

   ```bash
   npx aata-agents doctor --json
   ```

   Verify `status === "ready"` and `data.ok === true`, then inspect
   `data.checks` for any `warn` or `fail` entries and resolve them before
   starting the bridge.

2. Give the user the exact start command:

   ```bash
   npx aata-agents start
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

Restart `npx aata-agents start` after configuration changes. Re-run
`npx aata-agents setup status --json` when unsure which mode/state is active.

| Request | Command(s) |
| --- | --- |
| Add an agent | `npx aata-agents agents add <driver> --yes --json` |
| Add a workspace | `npx aata-agents workspaces add <id> --path <directory> --yes --json` |
| Change the default agent | `npx aata-agents agents default <agentId> --yes --json` |
| Change the default locale | `npx aata-agents locales default <locale> --yes --json` |
| Change the invocation name | `npx aata-agents invocation set --locale <locale> "<name>" --yes --json` |
| Change security mode or PIN | `npx aata-agents security mode --agent <id> --mode <mode> --yes --json`; `npx aata-agents security pin --pin <4-digits> --yes --json` |
| Add another Alexa user | `npx aata-agents security users add <userId> --yes --json` |
| Remove an Alexa user | `npx aata-agents security users remove <userId> --yes --json` |
| List allowed Alexa users | `npx aata-agents security users list --json` |
| Update endpoint, certificate, or Skill ID | `npx aata-agents skill configure --endpoint-url <url> --ssl-cert <type> --skill-id <id> --yes --json` |
| List existing development-stage skills | `npx aata-agents skill list --json` |
| Check remote skill drift | `npx aata-agents skill status --json` |
| Enable Echo outbound later | `npx aata-agents echo devices --json`, then `npx aata-agents echo setup --device "<name>" --proactive --yes --json` |
| Disable Echo outbound | `npx aata-agents echo setup --disable --yes --json` |
| Troubleshoot runtime or config | `npx aata-agents doctor --json` |
