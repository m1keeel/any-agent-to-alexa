#!/usr/bin/env node
import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const scenario = process.env.AATA_ALEXACLI_SCENARIO ?? 'ok'
const logPath = process.env.AATA_ALEXACLI_LOG

if (logPath !== undefined) {
  appendFileSync(logPath, `${JSON.stringify(args)}\n`)
}

function exitWith(code, stdout = '', stderr = '') {
  if (stdout !== '') {
    process.stdout.write(stdout)
  }
  if (stderr !== '') {
    process.stderr.write(stderr)
  }
  process.exit(code)
}

const DEVICES = [
  {
    name: 'Office',
    serialNumber: 'SN-1',
    deviceType: 'ECHO_DOT',
    online: true,
  },
  { name: 'Kitchen', serialNumber: 'SN-2', deviceType: 'ECHO_SHOW' },
]

if (scenario === 'hang') {
  setInterval(() => undefined, 1000)
} else if (args[0] === 'auth' && args[1] === 'status') {
  if (scenario === 'auth-fail') {
    exitWith(2, '', 'Error: authentication expired; run alexacli auth\n')
  }
  if (scenario === 'auth-json-unsupported' && args.includes('--json')) {
    exitWith(1, '', 'Error: unknown flag --json\n')
  }
  if (scenario === 'auth-not-configured') {
    exitWith(
      0,
      `${JSON.stringify({
        message: "Not configured. Run 'alexacli auth' to set up.",
        success: true,
      })}\n`,
    )
  }
  if (scenario === 'auth-false') {
    exitWith(0, `${JSON.stringify({ authenticated: false })}\n`)
  }
  if (scenario === 'auth-json-string') {
    exitWith(0, `${JSON.stringify("Not authenticated; run 'alexacli auth'")}\n`)
  }
  if (scenario === 'auth-secret-detail') {
    exitWith(
      0,
      `${JSON.stringify({
        success: false,
        message:
          'Request failed with "password":"quoted-secret", "token":"token-secret" and Atnr|abc.def',
      })}\n`,
    )
  }
  exitWith(0, `${JSON.stringify({ ok: true, authenticated: true })}\n`)
} else if (args[0] === 'devices') {
  if (scenario === 'devices-fail') {
    exitWith(1, '', 'Error: no session found\n')
  }
  if (scenario === 'devices-auth-expired') {
    exitWith(1, '', 'Error: authentication expired; run alexacli auth\n')
  }
  if (scenario === 'devices-envelope') {
    exitWith(0, `${JSON.stringify({ data: DEVICES, success: true })}\n`)
  }
  if (scenario === 'devices-data-object') {
    exitWith(0, `${JSON.stringify({ data: { devices: DEVICES } })}\n`)
  }
  exitWith(0, `${JSON.stringify(DEVICES)}\n`)
} else if (args[0] === 'speak') {
  if (scenario === 'device-not-found') {
    exitWith(1, '', 'Error: device Office not found\n')
  }
  if (scenario === 'provider-fail') {
    exitWith(1, '', 'Error: request failed Bearer super-secret secret=abcdef\n')
  }
  if (scenario === 'provider-fail-json') {
    exitWith(
      1,
      '',
      'Error: {"access_token":"Atza|abc.def","password":"quoted-secret"}\n',
    )
  }
  exitWith(0, 'ok\n')
} else if (args[0] === 'command') {
  exitWith(0, 'ok\n')
} else if (args[0] === 'ask') {
  if (scenario === 'ask-data-response') {
    exitWith(
      0,
      `${JSON.stringify({ data: { response: 'It is noon.' }, success: true })}\n`,
    )
  }
  if (scenario === 'ask-data-string') {
    exitWith(0, `${JSON.stringify({ data: 'It is noon.' })}\n`)
  }
  exitWith(0, `${JSON.stringify({ response: { text: 'It is noon.' } })}\n`)
} else {
  exitWith(1, '', `unknown command: ${args.join(' ')}\n`)
}
