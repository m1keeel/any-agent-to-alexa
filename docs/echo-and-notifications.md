# Echo Notifications & Reverse Control

Outbound Echo support is optional and disabled by default. It uses
[`buddyh/alexa-cli`](https://github.com/buddyh/alexa-cli) (`alexacli`, MIT) as a
subprocess provider (`shell: false`), so AATA never bundles Amazon login or
cookie code.

---

## Install & Authenticate `alexacli`

```bash
brew install buddyh/tap/alexacli
# or
go install github.com/buddyh/alexa-cli/cmd/alexa@latest

alexacli auth
alexacli devices --json
```

---

## Full Outbound & Notification Configuration

Enable outbound Echo speech and webhooks in `~/.any-agent-alexa/config.json`:

```json
{
  "outbound": {
    "alexa": {
      "enabled": true,
      "provider": "alexacli",
      "binary": "alexacli",
      "timeoutMs": 15000,
      "mode": "speak",
      "defaultDevice": "Office",
      "deviceMap": {
        "amzn1.ask.device.XXXXXXXX": "Office"
      },
      "quietHours": {
        "enabled": true,
        "start": "23:00",
        "end": "08:00",
        "timezone": "Europe/Madrid"
      }
    }
  },
  "notifications": {
    "enabled": true,
    "events": ["job.completed", "job.failed", "job.needs_approval"],
    "includeResultText": true,
    "maxSpokenChars": 300,
    "progress": {
      "enabled": false,
      "minIntervalMs": 20000,
      "onlyOnPhaseChange": true,
      "maxUpdatesPerJob": 3
    },
    "channels": [
      { "id": "echo-default", "type": "alexa-echo", "enabled": true },
      {
        "id": "ntfy-alerts",
        "type": "webhook",
        "enabled": true,
        "url": "https://ntfy.sh/my-private-topic",
        "format": "text",
        "headers": { "Priority": "default" },
        "timeoutMs": 5000,
        "maxRetries": 1
      }
    ]
  }
}
```

### Delivery rules & validation

- **`mode: "announce"`** broadcasts to every Echo and does not require a target
  device. **`mode: "speak"`** resolves `deviceMap[ASK deviceId]` first, then
  falls back to `defaultDevice`.
- **Fail-closed config validation:** an enabled `speak` setup without a target,
  invalid quiet-hours times or IANA timezones, duplicate channel ids, invalid
  webhook URLs, and an enabled `alexa-echo` channel without
  `outbound.alexa.enabled` are rejected at load time.
- **Terminal events only by default:** asynchronous jobs that exceed
  `syncBudgetMs` notify on `job.completed`, `job.failed`, or
  `job.needs_approval`. Synchronous answers never trigger a duplicate alert.
- **Opt-in throttled progress:** `job.progress` requires explicitly adding
  `"job.progress"` to `events` (or a channel's `events`) and setting
  `notifications.progress.enabled: true`. Delivery is bounded by
  `minIntervalMs` (`5000–120000`), `onlyOnPhaseChange`, and `maxUpdatesPerJob`
  (`1–10`), and suppressed while the user is actively polling by voice (unless
  detached with `No`).
- **Isolation & retries:** delivery is fire-and-forget, audited as
  `notification.dispatch`, and never fails a job or delays `POST /alexa`.
  Webhook retries cover network errors, timeouts, `429`, and `5xx`; `4xx` errors
  are not retried. Secrets, auth headers, and Amazon tokens are never logged.

---

## Reverse Control (`aata echo`)

Let scripts, hooks, or coding agents speak on your Echo devices or run smart-home
commands:

```bash
aata echo devices --json
aata echo speak "Deployment finished successfully." -d "Office"
aata echo speak "Dinner is ready!" --announce
aata echo command "turn off the lights" -d "Kitchen"
aata echo ask "what is the temperature" -d "Kitchen" --json
aata echo bind --device "Office"
```

`aata echo bind` reads the last ASK `deviceId` observed by the bridge (or
`--ask-device-id`), verifies the Echo name via `alexacli devices --json`, and
writes `outbound.alexa.deviceMap` atomically. Restart `aata start` after config
changes.

---

## Shipped Agent Skills

AATA ships two Agent Skills ready for coding agents:

- **[`skills/aata-setup/SKILL.md`](../skills/aata-setup/SKILL.md)** —
  agent-assisted first-run onboarding, resume, and day-2 reconfiguration using
  the non-interactive `--json` CLI workflow.
- **[`skills/aata-echo/SKILL.md`](../skills/aata-echo/SKILL.md)** — reverse Echo
  control (`devices`, `speak`, `command`, `ask`) directly from your agent.

Install or copy them into your agent's skills directory and point them at the
same configuration:

```bash
npx aata-agents setup status --json
npx aata-agents setup --resume --user-id <userId> --yes --json
npx aata-agents echo devices --json
npx aata-agents echo speak "Tests are green." -d "Office"
```
