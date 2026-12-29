# aata-agents — Any Agent to Alexa CLI

`aata-agents` is the self-hosted CLI and bridge daemon that connects AI coding
and assistant agents to **Amazon Alexa / Echo** devices. It exposes a signed
Alexa skill endpoint on your own machine, routes spoken requests to local
agents or remote HTTP agents, persists jobs and sessions in SQLite, and speaks
answers back through Alexa — no AWS Lambda required.

## Prerequisites

- Node.js **>= 22.13.0**
- An Amazon developer account and an Echo device or the Alexa developer-console
  simulator

## Quick start

```bash
npx aata-agents setup
npx aata-agents doctor
npx aata-agents start
```

Or install globally and run the `aata` executable:

```bash
npm install -g aata-agents
aata setup
aata doctor
aata start
```

See the [full setup guide](https://github.com/m1keeel/any-agent-to-alexa#quick-start)
for the Alexa skill endpoint, tunnel, and configuration steps.

## Supported drivers

`aata-agents` ships eight drivers behind one normalized contract:
`claude-code`, `codex`, `opencode`, `antigravity`, `hermes`, `acp`,
`http-agent`, and `generic-cli`.

## Supported Alexa locales

`en-US`, `es-ES`, `es-MX`, and `es-US`, driven by a single declarative manifest
and JSON voice catalogs.

## Security model

- ASK signature and timestamp verification with an exact `applicationId` and a
  strict `allowedUserIds` allowlist.
- Per-agent and per-workspace execution policies: `read-only`, `confirm-write`
  (4-digit verbal PIN with salted `scrypt` hashing), and `auto`.
- Subprocesses always run with explicit argument arrays and `shell: false`.

## Documentation

- [Full documentation and setup guides](https://github.com/m1keeel/any-agent-to-alexa)
- [Agent-assisted setup skill](https://github.com/m1keeel/any-agent-to-alexa/blob/main/skills/aata-setup/SKILL.md)
- [Issue tracker](https://github.com/m1keeel/any-agent-to-alexa/issues)

## License

MIT
