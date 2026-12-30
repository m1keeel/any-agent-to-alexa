# Setup & Alexa Skill Deployment

This guide covers automated skill deployment via Amazon's official ASK CLI v2,
the manual Alexa Developer Console fallback, non-interactive agent/script
automation, and `aata doctor` diagnostics.

---

## Automated Skill Deployment (Opt-In)

AATA can create or update your private `development`-stage Alexa skill through
Amazon's official ASK CLI v2. Amazon credentials stay inside `ask-cli`; AATA
never reads, stores, or logs them.

```bash
# Install ask-cli first: npm install -g ask-cli
npx aata-agents skill auth       # authenticate and list vendor IDs
npx aata-agents skill deploy     # create/update models, wait for builds, enable testing
npx aata-agents skill status     # compare remote state with local settings
```

- `aata setup` offers opt-in automated deployment during interactive runs (or
  directly via `--deploy-skill`). Declining or failing falls back to the manual
  Alexa Developer Console workflow.
- Non-interactive `--yes` mode never installs binaries, launches browser
  authentication, or calls SMAPI unless `--deploy-skill` is explicitly passed.
- `aata locales` and `aata invocation` remind you to run `aata skill deploy`
  after local changes.
- Tailscale MagicDNS is detected read-only to suggest
  `https://<magicdns>/alexa` and `tailscale funnel <port>`; when Tailscale is
  not active, AATA prints the exact `cloudflared tunnel --url http://127.0.0.1:<port>`
  fallback. AATA never starts or modifies a tunnel.
- Only the `development` stage is managed: no skill deletion, no Store
  submission, and no `live`-stage changes.

During interactive setup, AATA also offers optional Echo onboarding: it checks
for `alexacli`, can install it with Homebrew after confirmation, runs
`alexacli auth`, selects `defaultDevice`, and enables an `alexa-echo`
notification channel. Declining or any failure leaves the rest of setup intact.
When `--resume` captures an Echo `deviceId`, AATA offers to bind it to the
configured default device.

---

## Manual Alexa Developer Console Fallback

If you prefer not to use `ask-cli`, you can configure the skill manually:

1. Run `npx aata-agents setup` first; it writes local configuration, generates
   the AATA-managed `skill-package/`, and prints the exact console URL and
   per-locale paths.
2. Create a **Custom** skill in the Alexa Developer Console with **Provision
   your own** hosting.
3. For each enabled locale, open **CUSTOM → Interaction Model → JSON Editor**,
   paste the generated model from
   `~/.any-agent-alexa/skill-package/interactionModels/custom/<locale>.json`,
   then click **Save Model** and **Build Model**.
4. Set **Endpoint → HTTPS** to the HTTPS URL printed by setup (ending in
   `/alexa`) and choose the certificate option matching your tunnel certificate.
5. Enable **Development** testing for your account.
6. Run `npx aata-agents setup --resume` and make a request from the simulator or
   an Echo. AATA shows the verified `userId` and asks for local confirmation
   before adding it to `allowedUserIds`.
7. Start `npx aata-agents start` and expose **only** port `3456` — never the
   loopback admin API on `3457`.
8. Test with phrases such as:
   - _"ask Claude to check the tests"_
   - _"check the time"_
   - _"how is it going"_
   - _"read me the result"_
   - _"start a new conversation"_
   - _"cancel the task"_

---

## Non-Interactive & Agent-Assisted Automation

Scripts and coding agents can compose onboarding step by step with `--json`
output:

- `npx aata-agents setup status --json`
- `npx aata-agents setup init`
- `npx aata-agents setup pair`
- `npx aata-agents skill configure`
- `npx aata-agents security users`
- `npx aata-agents echo setup --yes --json`

For one-shot automation with known Alexa IDs:

```bash
npx aata-agents setup \
  --config ~/.any-agent-alexa/config.json \
  --agent generic-cli \
  --locale en-US \
  --application-id amzn1.ask.skill.XXXXXXXX \
  --user-id amzn1.ask.account.XXXXXXXX \
  --yes --json
```

See [`skills/aata-setup/SKILL.md`](../skills/aata-setup/SKILL.md) for the full
agent-assisted onboarding and reconfiguration workflow.

---

## Diagnostics (`aata doctor`)

```bash
npx aata-agents doctor --config ~/.any-agent-alexa/config.json
```

`doctor` verifies:

- Node.js version and `node:sqlite` availability
- Configuration schema validity, signature bypass guards, and `allowedUserIds`
- Loopback-only admin API binding and `confirm-write` PIN readiness
- SQLite database writability
- Healthchecks for every enabled driver
- Optional `alexacli` installation, auth status, `defaultDevice`, and webhook
  transport warnings (e.g. plain-HTTP webhooks to non-loopback hosts)
- Non-blocking `ask-cli` readiness when `alexa.publishing` is configured

> Configuration changes do not hot-reload a running daemon; restart
> `aata start` after modifying `config.json`.
