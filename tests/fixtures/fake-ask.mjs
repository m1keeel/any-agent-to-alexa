#!/usr/bin/env node
import {
  appendFileSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'

const args = process.argv.slice(2)
const scenario = process.env.AATA_FAKE_ASK_SCENARIO ?? 'healthy'
const statePath = process.env.AATA_FAKE_ASK_STATE
const logPath = process.env.AATA_FAKE_ASK_LOG

const defaultState = {
  skillId: 'amzn1.ask.skill.fake',
  vendors: [
    {
      id: 'VENDOR_1',
      name: 'Fake Vendor',
      roles: ['ROLE_ADMINISTRATOR'],
    },
  ],
  locales: ['en-US'],
  invocationNames: { 'en-US': 'my agent' },
  endpointUrl: 'https://voice.example.test/alexa',
  sslCertificateType: 'Wildcard',
  enabled: true,
  statusPolls: 0,
  manifestPendingPolls: 1,
  modelPendingPolls: 1,
}

function readState() {
  if (statePath === undefined) {
    return { ...defaultState }
  }
  if (!existsSync(statePath)) {
    return { ...defaultState }
  }
  return { ...defaultState, ...JSON.parse(readFileSync(statePath, 'utf8')) }
}

const state = readState()

function saveState() {
  if (statePath !== undefined) {
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
  }
}

function log(entry) {
  if (logPath !== undefined) {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  }
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

function flag(name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const tempFiles = args
  .filter((value) => value.startsWith('file:'))
  .map((value) => value.slice('file:'.length))
log({
  args,
  tempFiles: tempFiles.map((path) => ({
    path,
    exists: existsSync(path),
    ...(existsSync(path)
      ? {
          contents: readFileSync(path, 'utf8'),
          mode: statSync(path).mode & 0o777,
        }
      : {}),
  })),
  scenario,
})

if (scenario === 'auth-fail') {
  fail('401 Unauthorized: profile is not configured')
}

if (args.includes('--version')) {
  process.stdout.write('ask-cli 2.30.0\n')
  process.exit(0)
}

if (args[0] !== 'smapi') {
  fail(`unexpected command: ${args.join(' ')}`)
}

const command = args[1]

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function statusSnapshot(status, errors = []) {
  return {
    lastUpdateRequest: {
      status,
      errors: errors.map((message) => ({ message })),
    },
  }
}

switch (command) {
  case 'get-vendor-list': {
    if (scenario === 'tos-fail') {
      print({ _links: {}, vendors: [] })
      break
    }
    const vendors =
      scenario === 'multi-vendor'
        ? [
            { id: 'VENDOR_1', name: 'Fake Vendor', roles: ['ROLE_ADMINISTRATOR'] },
            { id: 'VENDOR_2', name: 'Other Vendor', roles: ['ROLE_ADMINISTRATOR'] },
          ]
        : state.vendors
    print({ _links: {}, vendors })
    break
  }
  case 'create-skill-for-vendor': {
    if (scenario === 'create-fail') {
      fail('SMAPI rejected the manifest')
    }
    if (scenario === 'no-skill-id') {
      print({})
      break
    }
    print({ skillId: state.skillId })
    break
  }
  case 'update-skill-manifest':
  case 'update-interaction-model': {
    print({})
    break
  }
  case 'set-skill-enablement': {
    if (scenario === 'enable-fail') {
      fail('SMAPI enablement failed')
    }
    state.enabled = true
    saveState()
    print({})
    break
  }
  case 'get-skill-status': {
    state.statusPolls = (state.statusPolls ?? 0) + 1
    saveState()
    const polls = state.statusPolls
    const manifestDone =
      scenario !== 'timeout' &&
      scenario !== 'manifest-fail' &&
      polls > (state.manifestPendingPolls ?? 1)
    const modelsDone =
      scenario !== 'timeout' &&
      scenario !== 'manifest-fail' &&
      scenario !== 'model-fail' &&
      polls > (state.manifestPendingPolls ?? 1) + (state.modelPendingPolls ?? 1)
    const manifest =
      scenario === 'manifest-fail'
        ? statusSnapshot('FAILED', ['Manifest build failed'])
        : statusSnapshot(manifestDone ? 'SUCCEEDED' : 'IN_PROGRESS')
    const interactionModel = {}
    for (const locale of state.locales) {
      interactionModel[locale] =
        scenario === 'model-fail'
          ? statusSnapshot('FAILED', [`Model build failed for ${locale}`])
          : statusSnapshot(modelsDone ? 'SUCCEEDED' : 'IN_PROGRESS')
    }
    print({ manifest, interactionModel })
    break
  }
  case 'get-skill-enablement': {
    print({ enabled: state.enabled === true })
    break
  }
  case 'get-skill-manifest': {
    const locales = {}
    for (const locale of state.locales) {
      locales[locale] = { name: locale }
    }
    print({
      manifest: {
        apis: {
          custom: {
            endpoint: {
              uri: state.endpointUrl,
              sslCertificateType: state.sslCertificateType,
            },
          },
        },
        publishingInformation: { locales },
      },
    })
    break
  }
  case 'get-interaction-model': {
    const locale = flag('--locale') ?? state.locales[0]
    print({
      interactionModel: {
        languageModel: {
          invocationName:
            state.invocationNames[locale] ?? 'my agent',
        },
      },
    })
    break
  }
  default:
    fail(`unexpected smapi command: ${String(command)}`)
}
