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

if (scenario === 'hang') {
  setInterval(() => undefined, 1000)
} else if (args[0] === 'auth' && args[1] === 'status') {
  if (scenario === 'auth-fail') {
    exitWith(2, '', 'Error: authentication expired; run alexacli auth\n')
  }
  if (scenario === 'auth-json-unsupported' && args.includes('--json')) {
    exitWith(1, '', 'Error: unknown flag --json\n')
  }
  exitWith(0, `${JSON.stringify({ ok: true, authenticated: true })}\n`)
} else if (args[0] === 'devices') {
  if (scenario === 'devices-fail') {
    exitWith(1, '', 'Error: no session found\n')
  }
  exitWith(
    0,
    `${JSON.stringify([
      {
        name: 'Office',
        serialNumber: 'SN-1',
        deviceType: 'ECHO_DOT',
        online: true,
      },
      { name: 'Kitchen', serialNumber: 'SN-2', deviceType: 'ECHO_SHOW' },
    ])}\n`,
  )
} else if (args[0] === 'speak') {
  if (scenario === 'device-not-found') {
    exitWith(1, '', 'Error: device Office not found\n')
  }
  if (scenario === 'provider-fail') {
    exitWith(1, '', 'Error: request failed Bearer super-secret secret=abcdef\n')
  }
  exitWith(0, 'ok\n')
} else if (args[0] === 'command') {
  exitWith(0, 'ok\n')
} else if (args[0] === 'ask') {
  exitWith(0, `${JSON.stringify({ response: { text: 'It is noon.' } })}\n`)
} else {
  exitWith(1, '', `unknown command: ${args.join(' ')}\n`)
}
