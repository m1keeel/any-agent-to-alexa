---
name: aata-echo
description: Control Amazon Echo/Alexa devices through the `aata echo` CLI. Use when the user asks to speak or announce on an Echo, send a natural-language command to Alexa, ask Alexa a question, list Echo devices, or bind an Echo to the bridge.
---

# AATA Echo

Use `aata echo` when an agent needs to act on the physical world through an
Amazon Echo. The command talks to `alexacli`, so it requires a configured
`outbound.alexa` section and a working `alexacli` session.

Run every command with the user's config path when it is not the default:

```bash
aata echo <subcommand> --config ~/.any-agent-alexa/config.json [--json]
```

## Discover devices

```bash
aata echo devices --json
```

The JSON result lists `name`, optional `serialNumber`, `deviceType`, `online`,
`isDefault`, and `boundAskDeviceIds`. Use the exact `name` for `-d/--device`.

## Speak on an Echo

```bash
aata echo speak "Deployment finished successfully." -d "Office"
aata echo speak "Dinner is ready!" --announce
```

- `-d/--device <name>` targets one Echo.
- `--announce` broadcasts to every Echo and ignores `--device`.
- Without `--device`, the configured `outbound.alexa.defaultDevice` is used.
- Keep spoken text short: one or two natural sentences without markdown, code,
  URLs, or long paths.

## Send a voice command

```bash
aata echo command "turn off the lights" -d "Kitchen"
aata echo command "set a timer for ten minutes" -d "Office"
```

`command` sends natural language to Alexa for smart-home control, timers,
music, and routines.

## Ask Alexa a question

```bash
aata echo ask "what is the temperature" -d "Kitchen" --json
```

The JSON result contains `responseText` and `device`. Print `responseText` to
the user; do not read the whole envelope aloud.

## Bind an Echo to the bridge

```bash
aata echo bind --device "Office"
aata echo bind --ask-device-id amzn1.ask.device.XXXXXXXX --device "Office"
```

`bind` maps the last ASK device id observed by the bridge (or the explicit
`--ask-device-id`) to an Echo friendly name in `outbound.alexa.deviceMap`.
Without `--device`, it prompts interactively. Restart `aata start` afterwards.

## Safety notes

- Never paste Amazon cookies, refresh tokens, or `Authorization` headers into
  agent output. `aata echo` never prints them, and neither should you.
- Device names and spoken text are passed as literal subprocess arguments; do
  not wrap them in shell syntax.
- If a command fails with `ALEXACLI_NOT_FOUND`, install
  `buddyh/alexa-cli` or set `outbound.alexa.binary`.
- If it fails with `ALEXACLI_AUTH_EXPIRED`, ask the user to run
  `alexacli auth` themselves.
