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
  interactionModels: {},
  endpointUrl: 'https://voice.example.test/alexa',
  sslCertificateType: 'Wildcard',
  enabled: true,
  manifestPolls: 0,
  modelPolls: 0,
  manifestPendingPolls: 1,
  modelPendingPolls: 1,
  statusLog: [],
  skills: [
    {
      skillId: 'amzn1.ask.skill.fake',
      nameByLocale: { 'en-US': 'Fake Skill' },
      stage: 'development',
      lastUpdated: '2026-12-24T12:00:00Z',
      apis: ['custom'],
    },
  ],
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

if (scenario === 'hang') {
  await new Promise(() => {})
}

if (args.includes('--version')) {
  if (scenario === 'version-fail') {
    fail('ask-cli version check failed')
  }
  process.stdout.write('ask-cli 2.30.0\n')
  process.exit(0)
}

if (scenario === 'auth-fail') {
  fail('401 Unauthorized: profile is not configured')
}

if (scenario === 'cli-config-missing') {
  fail(
    'CliFileNotFoundError: File /Users/example/.ask/cli_config not exists.\n    at AppConfig.load (/usr/local/lib/node_modules/ask-cli/lib/app-config.js:42:11)',
  )
}

if (scenario === 'lwa-json-error') {
  fail(
    '{"access_token":"Atza|abc.def","client_secret":"shh","id_token":"id-token"}',
  )
}

if (scenario === 'structured-error') {
  fail(
    `[Error]: ${JSON.stringify({
      message: 'SMAPI request failed with Bearer super-secret and token=abcdef',
      response: { message: 'HTTP 400 Bad Request' },
      detail: {
        message: 'Endpoint is invalid',
        response: { message: 'Nested detail response' },
      },
      violations: [{ message: 'Missing locale' }],
      stack: 'CliError: boom\n    at doThing (/app/index.js:1:1)',
      access_token: 'Atza|abc.def',
    })}`,
  )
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
    if (scenario === 'invalid-json') {
      process.stdout.write('not json\n')
      process.exit(0)
    }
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
    if (args.includes('--vendor-id')) {
      fail("error: unknown option '--vendor-id'")
    }
    if (scenario === 'configure-error') {
      fail('Cannot configure this interface')
    }
    if (scenario === 'unknown-option') {
      fail("error: unknown option '--foo'")
    }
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
  case 'update-skill-manifest': {
    print({})
    break
  }
  case 'set-interaction-model': {
    if (scenario === 'interaction-model-unknown-option') {
      fail("error: unknown option '--foo'")
    }
    const locale = flag('--locale')
    const modelArg = flag('--interaction-model')
    if (
      locale !== undefined &&
      typeof modelArg === 'string' &&
      modelArg.startsWith('file:')
    ) {
      try {
        const parsed = JSON.parse(
          readFileSync(modelArg.slice('file:'.length), 'utf8'),
        )
        const languageModel = parsed?.interactionModel?.languageModel
        if (languageModel !== undefined) {
          state.interactionModels = {
            ...(state.interactionModels ?? {}),
            [locale]: languageModel,
          }
          saveState()
        }
      } catch {
        // Ignore malformed model payloads; error-path tests cover validation.
      }
    }
    print({})
    break
  }
  case 'set-skill-enablement': {
    if (scenario === 'enable-fail') {
      fail('SMAPI enablement failed')
    }
    if (scenario === 'enablement-unknown-option') {
      fail("error: unknown option '--foo'")
    }
    state.enabled = true
    saveState()
    print({})
    break
  }
  case 'get-skill-status': {
    if (scenario === 'status-404') {
      fail('404 Not Found')
    }
    if (scenario === 'invalid-status-json') {
      process.stdout.write('not json\n')
      process.exit(0)
    }
    state.manifestPolls = (state.manifestPolls ?? 0) + 1
    const manifestDone =
      scenario !== 'timeout' &&
      scenario !== 'manifest-fail' &&
      state.manifestPolls > (state.manifestPendingPolls ?? 1)
    const omitInteractionModel =
      scenario === 'status-manifest-only' ||
      state.omitInteractionModels === true
    let modelsDone = false
    if (!omitInteractionModel && manifestDone && scenario !== 'model-fail') {
      state.modelPolls = (state.modelPolls ?? 0) + 1
      modelsDone = state.modelPolls > (state.modelPendingPolls ?? 1)
    }
    const manifest =
      scenario === 'manifest-fail'
        ? statusSnapshot('FAILED', ['Manifest build failed'])
        : statusSnapshot(manifestDone ? 'SUCCEEDED' : 'IN_PROGRESS')
    const interactionModel = {}
    for (const locale of omitInteractionModel ? [] : state.locales) {
      interactionModel[locale] =
        scenario === 'model-fail'
          ? statusSnapshot('FAILED', [`Model build failed for ${locale}`])
          : statusSnapshot(modelsDone ? 'SUCCEEDED' : 'IN_PROGRESS')
    }
    state.statusLog = [
      ...(state.statusLog ?? []),
      {
        manifest: manifest.lastUpdateRequest.status,
        interactionModel: Object.fromEntries(
          Object.entries(interactionModel).map(([locale, value]) => [
            locale,
            value.lastUpdateRequest.status,
          ]),
        ),
      },
    ]
    saveState()
    print(
      omitInteractionModel
        ? { manifest }
        : { manifest, interactionModel },
    )
    break
  }
  case 'get-skill-enablement':
  case 'get-skill-enablement-status': {
    if (scenario === 'enablement-empty') {
      process.exit(0)
    }
    if (scenario === 'enablement-404') {
      fail('404 Not Found')
    }
    if (scenario === 'enablement-plain-success') {
      process.stdout.write('Command executed successfully!\n')
      process.exit(0)
    }
    if (scenario === 'enablement-disabled') {
      print({ enabled: false })
      break
    }
    if (scenario === 'enablement-status-only') {
      if (command === 'get-skill-enablement') {
        fail('unknown command: get-skill-enablement')
      }
      process.exit(0)
    }
    if (scenario === 'enablement-legacy-only') {
      if (command === 'get-skill-enablement-status') {
        fail('unknown command: get-skill-enablement-status')
      }
      print({ enabled: state.enabled === true })
      break
    }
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
    if (scenario === 'model-404') {
      fail('404 Not Found')
    }
    const locale = flag('--locale') ?? state.locales[0]
    const stored = state.interactionModels?.[locale]
    if (stored !== undefined && stored !== null) {
      print({ interactionModel: { languageModel: stored } })
      break
    }
    const templatePath = new URL(
      `../../packages/alexa-skill/skill-package/interactionModels/custom/${locale}.json`,
      import.meta.url,
    )
    if (existsSync(templatePath)) {
      const template = JSON.parse(readFileSync(templatePath, 'utf8'))
      const languageModel = template.interactionModel.languageModel
      languageModel.invocationName =
        state.invocationNames[locale] ?? languageModel.invocationName
      print({ interactionModel: { languageModel } })
      break
    }
    print({
      interactionModel: {
        languageModel: {
          invocationName: state.invocationNames[locale] ?? 'my agent',
          intents: [],
          types: [],
        },
      },
    })
    break
  }
  case 'list-skills-for-vendor': {
    if (args.includes('--vendor-id')) {
      fail("error: unknown option '--vendor-id'")
    }
    if (scenario === 'skills-fail') {
      fail('SMAPI list-skills-for-vendor failed')
    }
    if (scenario === 'skills-tos-fail') {
      fail('No vendor profile was found for this account')
    }
    if (scenario === 'invalid-skills-json') {
      process.stdout.write('not json\n')
      process.exit(0)
    }
    if (scenario === 'skills-repeated-token') {
      print({
        skills: state.skills,
        isTruncated: true,
        nextToken: 'stuck-token',
      })
      break
    }
    if (scenario === 'skills-infinite-pages') {
      const page = Number(state.skillPage ?? 0) + 1
      state.skillPage = page
      saveState()
      print({
        skills: [
          {
            skillId: `amzn1.ask.skill.page-${page}`,
            nameByLocale: { 'en-US': `Page ${page}` },
            stage: 'development',
            apis: ['custom'],
          },
        ],
        isTruncated: true,
        nextToken: `page-${page}`,
      })
      break
    }
    if (
      state.skillPages !== null &&
      typeof state.skillPages === 'object' &&
      !Array.isArray(state.skillPages)
    ) {
      const requested = flag('--next-token') ?? 'first'
      const page = state.skillPages[requested]
      print(page ?? { skills: [], isTruncated: false })
      break
    }
    print({ skills: state.skills, isTruncated: false })
    break
  }
  default:
    fail(`unexpected smapi command: ${String(command)}`)
}
