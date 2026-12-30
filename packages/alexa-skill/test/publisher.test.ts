import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AskCliSkillPublisher,
  SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
  SkillPublisherError,
  deploySkillPackage,
  inspectSkillStatus,
  type AlexaSkillPublisher,
  type RemoteLanguageModel,
  type SkillPackageSettings,
  type SmapiBuildStateSnapshot,
} from '../src/index.js'

const fixture = fileURLToPath(
  new URL('../../../tests/fixtures/fake-ask.mjs', import.meta.url),
)

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aata-publisher-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface FakeCall {
  args: string[]
  tempFiles: Array<{
    path: string
    exists: boolean
    contents?: string
    mode?: number
  }>
}

function fakeEnv(
  dir: string,
  options: {
    scenario?: string
    state?: Record<string, unknown>
  } = {},
): NodeJS.ProcessEnv {
  const statePath = join(dir, 'fake-ask-state.json')
  writeFileSync(statePath, `${JSON.stringify(options.state ?? {}, null, 2)}\n`)
  const logPath = join(dir, 'fake-ask-log.jsonl')
  return {
    ...process.env,
    AATA_FAKE_ASK_STATE: statePath,
    AATA_FAKE_ASK_LOG: logPath,
    ...(options.scenario !== undefined
      ? { AATA_FAKE_ASK_SCENARIO: options.scenario }
      : {}),
  }
}

function publisherFor(env: NodeJS.ProcessEnv): AskCliSkillPublisher {
  return new AskCliSkillPublisher({
    binary: fixture,
    profile: 'default',
    env,
  })
}

function calls(env: NodeJS.ProcessEnv): FakeCall[] {
  const path = env['AATA_FAKE_ASK_LOG']
  if (path === undefined || !existsSync(path)) {
    return []
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall)
}

function fakeState(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const path = env['AATA_FAKE_ASK_STATE']
  if (path === undefined || !existsSync(path)) {
    return {}
  }
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function settings(
  overrides: Partial<SkillPackageSettings> = {},
): SkillPackageSettings {
  return {
    enabledLocales: ['en-US'],
    defaultLocale: 'en-US',
    invocationNames: {},
    endpointUrl: 'https://voice.example.test/alexa',
    ...overrides,
  }
}

function multiLocaleSettings(): SkillPackageSettings {
  return settings({
    enabledLocales: ['en-US', 'es-ES'],
    defaultLocale: 'en-US',
    invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
  })
}

function stubPublisher(
  options: {
    manifest?: SmapiBuildStateSnapshot
    interactionModels?: Record<string, SmapiBuildStateSnapshot>
    locales?: string[]
    invocationNames?: Record<string, string | undefined>
    languageModels?: Record<string, RemoteLanguageModel | undefined>
    enabled?: boolean
  } = {},
): AlexaSkillPublisher {
  const manifest = options.manifest ?? { status: 'SUCCEEDED', errors: [] }
  const interactionModels = options.interactionModels ?? {}
  const locales = options.locales ?? ['en-US']
  const invocationNames = options.invocationNames ?? {}
  const publisher: AlexaSkillPublisher = {
    kind: 'stub',
    healthcheck: async () => ({ ok: true }),
    listVendors: async () => [{ id: 'VENDOR_1', name: 'Vendor', roles: [] }],
    listSkills: async () => [],
    createSkill: async () => ({ skillId: 'amzn1.ask.skill.fake' }),
    updateManifest: async () => undefined,
    updateInteractionModel: async () => undefined,
    getSkillStatus: async () => ({ manifest, interactionModels }),
    enableForTesting: async () => undefined,
    getEnablementStatus: async () => options.enabled ?? true,
    getManifestSummary: async () => ({
      endpointUrl: 'https://voice.example.test/alexa',
      sslCertificateType: 'Wildcard',
      locales,
    }),
    getInteractionModelInvocationName: async (_skillId, locale) =>
      invocationNames[locale],
  }
  if (options.languageModels === undefined) {
    return publisher
  }
  return {
    ...publisher,
    getInteractionModel: async (_skillId, locale) =>
      options.languageModels?.[locale],
  }
}

function localLanguageModel(locale: string): RemoteLanguageModel {
  const parsed = JSON.parse(
    readFileSync(
      new URL(
        `../skill-package/interactionModels/custom/${locale}.json`,
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { interactionModel: { languageModel: RemoteLanguageModel } }
  return JSON.parse(
    JSON.stringify(parsed.interactionModel.languageModel),
  ) as RemoteLanguageModel
}

function findIntent(
  model: RemoteLanguageModel,
  name: string,
): NonNullable<RemoteLanguageModel['intents'][number]> {
  const intent = model.intents.find((entry) => entry.name === name)
  if (intent === undefined) {
    throw new Error(`Missing intent ${name}`)
  }
  return intent
}

function deployOptions() {
  let clock = 0
  return {
    sleep: async (milliseconds: number) => {
      clock += milliseconds
    },
    now: () => clock,
    buildPollIntervalMs: 1000,
    buildTimeoutMs: 60_000,
  }
}

async function expectPublisherError(
  promise: Promise<unknown>,
  code: string,
): Promise<SkillPublisherError> {
  try {
    await promise
    throw new Error(`Expected SkillPublisherError ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(SkillPublisherError)
    expect((error as SkillPublisherError).code).toBe(code)
    return error as SkillPublisherError
  }
}

describe('AskCliSkillPublisher + deploySkillPackage', () => {
  it('creates a skill, uploads every locale and enables testing', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
      },
    })
    const publisher = publisherFor(env)
    const result = await deploySkillPackage(publisher, {
      settings: settings({
        enabledLocales: ['en-US', 'es-ES'],
        defaultLocale: 'en-US',
      }),
      ...deployOptions(),
    })

    expect(result).toMatchObject({
      action: 'created',
      skillId: 'amzn1.ask.skill.fake',
      vendorId: 'VENDOR_1',
      endpointUrl: 'https://voice.example.test/alexa',
      sslCertificateType: 'Wildcard',
      enabledForTesting: true,
    })
    expect(result.enabledLocales).toEqual(['en-US', 'es-ES'])

    const statusLog = fakeState(env)['statusLog'] as Array<{
      manifest: string
      interactionModel: Record<string, string>
    }>
    expect(statusLog.map((entry) => entry.manifest)).toContain('IN_PROGRESS')
    expect(statusLog.map((entry) => entry.manifest)).toContain('SUCCEEDED')
    expect(statusLog.map((entry) => entry.interactionModel['en-US'])).toContain(
      'IN_PROGRESS',
    )
    expect(statusLog.map((entry) => entry.interactionModel['en-US'])).toContain(
      'SUCCEEDED',
    )

    const recorded = calls(env)
    const commands = recorded.map((call) => call.args[1])
    expect(commands).toContain('create-skill-for-vendor')
    expect(commands).not.toContain('update-skill-manifest')
    expect(commands).not.toContain('update-interaction-model')
    expect(
      commands.filter((command) => command === 'set-interaction-model'),
    ).toHaveLength(2)
    expect(commands).toContain('set-skill-enablement')

    const createCall = recorded.find(
      (call) => call.args[1] === 'create-skill-for-vendor',
    )
    expect(createCall?.args).not.toContain('--vendor-id')
    const createPayload = JSON.parse(
      createCall?.tempFiles[0]?.contents ?? 'null',
    ) as {
      vendorId: string
      manifest: {
        manifestVersion: string
        publishingInformation: { category: string }
        apis: {
          custom: {
            endpoint: { uri: string; sslCertificateType: string }
          }
        }
      }
    }
    expect(createPayload.vendorId).toBe('VENDOR_1')
    expect(createPayload.manifest.manifestVersion).toBe('1.0')
    expect(createPayload.manifest.publishingInformation.category).toBe(
      'ORGANIZERS_AND_ASSISTANTS',
    )
    expect(createPayload.manifest.apis.custom.endpoint.uri).toBe(
      'https://voice.example.test/alexa',
    )
    expect(createPayload.manifest.apis.custom.endpoint.sslCertificateType).toBe(
      'Wildcard',
    )

    const tempFiles = recorded.flatMap((call) => call.tempFiles)
    expect(tempFiles.length).toBeGreaterThan(0)
    for (const file of tempFiles) {
      expect(file.exists).toBe(true)
      if (process.platform !== 'win32') {
        expect(file.mode).toBe(0o600)
      }
      expect(existsSync(file.path)).toBe(false)
    }
  })

  it('updates an existing skill instead of creating one', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
      },
    })
    const publisher = publisherFor(env)
    const result = await deploySkillPackage(publisher, {
      settings: settings({ sslCertificateType: 'Trusted' }),
      existingSkillId: 'amzn1.ask.skill.existing',
      ...deployOptions(),
    })

    expect(result.action).toBe('updated')
    expect(result.skillId).toBe('amzn1.ask.skill.existing')
    expect(result.sslCertificateType).toBe('Trusted')
    const recorded = calls(env)
    const commands = recorded.map((call) => call.args[1])
    expect(commands).toContain('update-skill-manifest')
    expect(commands).not.toContain('create-skill-for-vendor')
    const updateCall = recorded.find(
      (call) => call.args[1] === 'update-skill-manifest',
    )
    const updatePayload = JSON.parse(
      updateCall?.tempFiles[0]?.contents ?? 'null',
    ) as {
      manifest: {
        manifestVersion: string
        apis: { custom: { endpoint: { sslCertificateType: string } } }
      }
    }
    expect(updatePayload.manifest.manifestVersion).toBe('1.0')
    expect(updatePayload.manifest.apis.custom.endpoint.sslCertificateType).toBe(
      'Trusted',
    )
  })

  it('fails closed for a missing binary', async () => {
    const dir = tempDir()
    const publisher = new AskCliSkillPublisher({
      binary: join(dir, 'missing-ask'),
      profile: 'default',
      env: process.env,
    })
    await expectPublisherError(
      deploySkillPackage(publisher, {
        settings: settings(),
        ...deployOptions(),
      }),
      'ASK_NOT_INSTALLED',
    )
  })

  it('maps authentication failures', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'auth-fail' })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'ASK_AUTH_REQUIRED',
    )
  })

  it('maps a missing ask-cli config file to ASK_AUTH_REQUIRED', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'cli-config-missing' })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'ASK_AUTH_REQUIRED',
    )
    const error = await expectPublisherError(
      publisherFor(env).listVendors(),
      'ASK_AUTH_REQUIRED',
    )
    expect(error.message).toContain('aata skill auth')
  })

  it('propagates local ask-cli option errors as COMMAND_FAILED', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'unknown-option' })
    const error = await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'COMMAND_FAILED',
    )
    expect(error.message).not.toContain('Amazon rejected')
    expect(error.message).not.toContain('MANIFEST_UPDATE_FAILED')
  })

  it('propagates local interaction model CLI errors as COMMAND_FAILED', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'interaction-model-unknown-option',
      state: { locales: ['en-US'] },
    })
    const error = await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        existingSkillId: 'amzn1.ask.skill.existing',
        ...deployOptions(),
      }),
      'COMMAND_FAILED',
    )
    expect(error.message).not.toContain('MODEL_BUILD_FAILED')
  })

  it('propagates local enablement CLI errors as COMMAND_FAILED', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'enablement-unknown-option',
      state: { locales: ['en-US'] },
    })
    const error = await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'COMMAND_FAILED',
    )
    expect(error.message).not.toContain('ENABLEMENT_FAILED')
    expect(error.message).not.toContain('Could not enable')
  })

  it('propagates local ask-cli timeouts without blaming Amazon', async () => {
    const publisher = {
      kind: 'fake-timeout',
      healthcheck: async () => ({ ok: true }),
      listVendors: async () => [{ id: 'VENDOR_1', name: 'Vendor', roles: [] }],
      listSkills: async () => [],
      createSkill: async () => {
        throw new SkillPublisherError(
          'COMMAND_FAILED',
          'ask command timed out after 30000 ms',
        )
      },
      updateManifest: async () => undefined,
      updateInteractionModel: async () => undefined,
      getSkillStatus: async () => ({
        manifest: { status: 'SUCCEEDED' as const, errors: [] },
        interactionModels: {},
      }),
      enableForTesting: async () => undefined,
      getEnablementStatus: async () => true,
      getManifestSummary: async () => ({
        locales: [],
      }),
      getInteractionModelInvocationName: async () => undefined,
    }
    const error = await expectPublisherError(
      deploySkillPackage(publisher, {
        settings: settings(),
        ...deployOptions(),
      }),
      'COMMAND_FAILED',
    )
    expect(error.message).not.toContain('Amazon rejected')
  })

  it('maps missing vendor registration to the Amazon ToS error', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'tos-fail' })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'AMAZON_TOS_REQUIRED',
    )
  })

  it('reports ambiguous vendors and attaches the candidates', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'multi-vendor' })
    const error = await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'VENDOR_AMBIGUOUS',
    )
    expect(error.vendors?.map((vendor) => vendor.id)).toEqual([
      'VENDOR_1',
      'VENDOR_2',
    ])
  })

  it('rejects a placeholder or missing endpoint before calling SMAPI', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir)
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings({ endpointUrl: SKILL_PACKAGE_ENDPOINT_PLACEHOLDER }),
        ...deployOptions(),
      }),
      'ENDPOINT_REQUIRED',
    )
    const withoutEndpoint = settings()
    delete withoutEndpoint.endpointUrl
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: withoutEndpoint,
        ...deployOptions(),
      }),
      'ENDPOINT_REQUIRED',
    )
    expect(calls(env)).toEqual([])
  })

  it('rejects loopback or invalid endpoint URLs with ENDPOINT_INVALID before calling SMAPI', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir)
    for (const endpointUrl of [
      'https://localhost/alexa',
      'https://127.0.0.2/alexa',
      'http://insecure.example.test/alexa',
    ]) {
      await expectPublisherError(
        deploySkillPackage(publisherFor(env), {
          settings: settings({ endpointUrl }),
          ...deployOptions(),
        }),
        'ENDPOINT_INVALID',
      )
    }
    expect(calls(env)).toEqual([])
  })

  it('maps manifest create failures', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'create-fail',
      state: { locales: ['en-US'] },
    })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'MANIFEST_UPDATE_FAILED',
    )
  })

  it('maps enablement failures', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'enable-fail',
      state: { locales: ['en-US'] },
    })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'ENABLEMENT_FAILED',
    )
  })

  it('fails fast when an interaction model build fails and cleans temp files', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'model-fail',
      state: { locales: ['en-US'] },
    })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'MODEL_BUILD_FAILED',
    )
    const recorded = calls(env)
    const tempPaths = recorded.flatMap((call) =>
      call.tempFiles.map((file) => file.path),
    )
    expect(tempPaths.length).toBeGreaterThan(0)
    for (const path of tempPaths) {
      expect(existsSync(path)).toBe(false)
    }
  })

  it('fails fast when the manifest build fails', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'manifest-fail',
      state: { locales: ['en-US'] },
    })
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        ...deployOptions(),
      }),
      'MANIFEST_UPDATE_FAILED',
    )
  })

  it('times out while polling model builds', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'timeout',
      state: { locales: ['en-US'] },
    })
    let clock = 0
    await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        buildPollIntervalMs: 1000,
        buildTimeoutMs: 10_000,
        sleep: async (milliseconds: number) => {
          clock += milliseconds
        },
        now: () => clock,
      }),
      'MODEL_BUILD_TIMEOUT',
    )
  })
})

describe('AskCliSkillPublisher edge cases', () => {
  it('reports healthcheck version and missing binaries', async () => {
    const dir = tempDir()
    const healthy = await publisherFor(fakeEnv(dir)).healthcheck()
    expect(healthy).toMatchObject({ ok: true, version: '2.30.0' })

    const failedEnv = fakeEnv(dir, { scenario: 'version-fail' })
    const failed = await publisherFor(failedEnv).healthcheck()
    expect(failed.ok).toBe(false)

    const missing = await new AskCliSkillPublisher({
      binary: join(dir, 'missing-ask'),
      profile: 'default',
      env: process.env,
    }).healthcheck()
    expect(missing.ok).toBe(false)
  })

  it('times out a hung subprocess with COMMAND_FAILED', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'hang' })
    const publisher = new AskCliSkillPublisher({
      binary: fixture,
      profile: 'default',
      timeoutMs: 100,
      env,
    })
    await expectPublisherError(publisher.listVendors(), 'COMMAND_FAILED')
  })

  it('rejects unparseable stdout JSON', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'invalid-json' })
    await expectPublisherError(
      publisherFor(env).listVendors(),
      'COMMAND_FAILED',
    )

    const statusEnv = fakeEnv(dir, { scenario: 'invalid-status-json' })
    await expectPublisherError(
      publisherFor(statusEnv).getSkillStatus('amzn1.ask.skill.fake'),
      'COMMAND_FAILED',
    )
  })

  it('rejects a non-matching explicit vendor ID', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir)
    const error = await expectPublisherError(
      deploySkillPackage(publisherFor(env), {
        settings: settings(),
        vendorId: 'VENDOR_MISSING',
        ...deployOptions(),
      }),
      'VENDOR_AMBIGUOUS',
    )
    expect(error.vendors?.map((vendor) => vendor.id)).toEqual(['VENDOR_1'])
  })

  it('does not treat a non-auth "configure" error as an auth failure', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'configure-error' })
    await expectPublisherError(
      publisherFor(env).createSkill('VENDOR_1', '{}'),
      'COMMAND_FAILED',
    )
  })

  it('scrubs JSON-quoted LWA tokens and secrets from errors', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'lwa-json-error' })
    const error = await expectPublisherError(
      publisherFor(env).listVendors(),
      'COMMAND_FAILED',
    )
    const message = error.message
    expect(message).not.toContain('Atza|')
    expect(message).not.toContain('shh')
    expect(message).not.toContain('id-token')
    expect(message).toContain('[redacted]')
  })

  it('summarizes structured ask-cli error payloads without stack frames', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'structured-error' })
    const error = await expectPublisherError(
      publisherFor(env).listVendors(),
      'COMMAND_FAILED',
    )
    const message = error.message
    expect(message).toContain('SMAPI request failed')
    expect(message).toContain('HTTP 400 Bad Request')
    expect(message).toContain('Endpoint is invalid')
    expect(message).toContain('Nested detail response')
    expect(message).toContain('Missing locale')
    expect(message).not.toContain('doThing')
    expect(message).not.toContain('CliError')
    expect(message).not.toContain('<stack>')
    expect(message).not.toContain('super-secret')
    expect(message).not.toContain('abcdef')
    expect(message).not.toContain('Atza|')
    expect(message).toContain('[redacted]')
  })

  it('reads enabled, disabled and compatibility enablement responses', async () => {
    const dir = tempDir()
    const empty = fakeEnv(dir, {
      scenario: 'enablement-empty',
      state: { enabled: true },
    })
    expect(
      await publisherFor(empty).getEnablementStatus('amzn1.ask.skill.fake'),
    ).toBe(true)

    const plainSuccess = fakeEnv(dir, {
      scenario: 'enablement-plain-success',
      state: { enabled: true },
    })
    expect(
      await publisherFor(plainSuccess).getEnablementStatus(
        'amzn1.ask.skill.fake',
      ),
    ).toBe(true)

    const disabled = fakeEnv(dir, {
      scenario: 'enablement-disabled',
      state: { enabled: true },
    })
    expect(
      await publisherFor(disabled).getEnablementStatus('amzn1.ask.skill.fake'),
    ).toBe(false)

    const notFound = fakeEnv(dir, {
      scenario: 'enablement-404',
      state: { enabled: false },
    })
    expect(
      await publisherFor(notFound).getEnablementStatus('amzn1.ask.skill.fake'),
    ).toBe(false)

    const compatibility = fakeEnv(dir, {
      scenario: 'enablement-status-only',
      state: { enabled: true },
    })
    expect(
      await publisherFor(compatibility).getEnablementStatus(
        'amzn1.ask.skill.fake',
      ),
    ).toBe(true)

    const legacyDir = tempDir()
    const legacy = fakeEnv(legacyDir, {
      scenario: 'enablement-legacy-only',
      state: { enabled: true },
    })
    expect(
      await publisherFor(legacy).getEnablementStatus('amzn1.ask.skill.fake'),
    ).toBe(true)
    expect(calls(legacy).map((call) => call.args[1])).toEqual([
      'get-skill-enablement-status',
      'get-skill-enablement',
    ])

    const auth = fakeEnv(dir, { scenario: 'auth-fail' })
    await expectPublisherError(
      publisherFor(auth).getEnablementStatus('amzn1.ask.skill.fake'),
      'ASK_AUTH_REQUIRED',
    )
  })

  it('returns undefined when a remote interaction model is missing', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'model-404' })
    expect(
      await publisherFor(env).getInteractionModelInvocationName(
        'amzn1.ask.skill.fake',
        'en-US',
      ),
    ).toBeUndefined()
  })
})

describe('AskCliSkillPublisher.listSkills', () => {
  it('filters to development custom skills and follows nextToken pagination', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        skillPages: {
          first: {
            skills: [
              {
                skillId: 'amzn1.ask.skill.dev-custom',
                nameByLocale: { 'en-US': 'Dev Custom', 'es-ES': '   ' },
                stage: 'development',
                lastUpdated: '2026-12-24T10:00:00Z',
                apis: ['custom', ''],
              },
              {
                skillId: 'amzn1.ask.skill.dev-alexa',
                nameByLocale: { 'en-US': 'Dev Alexa' },
                stage: 'DEVELOPMENT',
                lastUpdated: '2026-12-24T12:00:00Z',
                apis: ['alexa'],
              },
              {
                skillId: 'amzn1.ask.skill.live',
                nameByLocale: { 'en-US': 'Live' },
                stage: 'live',
                apis: ['custom'],
              },
              {
                nameByLocale: { 'en-US': 'Missing id' },
                stage: 'development',
                apis: ['custom'],
              },
              {
                id: 'amzn1.ask.skill.alias-id',
                nameByLocale: { 'en-US': 'Alias Id', 'fr-FR': 42 },
                stage: 'Development',
              },
            ],
            isTruncated: true,
            nextToken: 'next-1',
          },
          'next-1': {
            skills: [
              {
                skillId: 'amzn1.ask.skill.dev-newer',
                nameByLocale: { 'en-US': 'Newer', 'es-MX': 'Mas nueva' },
                stage: 'development',
                lastUpdated: '2026-12-24T12:00:00Z',
                apis: ['CUSTOM'],
              },
              {
                skillId: 'amzn1.ask.skill.dev-older',
                nameByLocale: {},
                stage: 'development',
                lastUpdated: '2026-12-24T09:00:00Z',
                apis: [],
              },
              {
                skillId: 'amzn1.ask.skill.dev-noncustom',
                nameByLocale: { 'en-US': 'Other' },
                stage: 'development',
                apis: ['alexa', 'custom-events'],
              },
            ],
            isTruncated: false,
          },
        },
      },
    })
    const skills = await publisherFor(env).listSkills('VENDOR_1')
    expect(skills).toEqual([
      {
        skillId: 'amzn1.ask.skill.dev-newer',
        nameByLocale: { 'en-US': 'Newer', 'es-MX': 'Mas nueva' },
        stage: 'development',
        lastUpdated: '2026-12-24T12:00:00Z',
        apis: ['CUSTOM'],
      },
      {
        skillId: 'amzn1.ask.skill.dev-custom',
        nameByLocale: { 'en-US': 'Dev Custom' },
        stage: 'development',
        lastUpdated: '2026-12-24T10:00:00Z',
        apis: ['custom'],
      },
      {
        skillId: 'amzn1.ask.skill.dev-older',
        nameByLocale: {},
        stage: 'development',
        lastUpdated: '2026-12-24T09:00:00Z',
        apis: [],
      },
      {
        skillId: 'amzn1.ask.skill.alias-id',
        nameByLocale: { 'en-US': 'Alias Id' },
        stage: 'Development',
      },
    ])
    const recorded = calls(env)
    expect(recorded).toHaveLength(2)
    expect(recorded[0]?.args).toEqual([
      'smapi',
      'list-skills-for-vendor',
      '--profile',
      'default',
    ])
    expect(recorded.every((call) => !call.args.includes('--vendor-id'))).toBe(
      true,
    )
    expect(recorded[1]?.args).toContain('--next-token')
    expect(recorded[1]?.args).toContain('next-1')
  })

  it('follows a nextToken even when isTruncated is false', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        skillPages: {
          first: {
            skills: [
              {
                skillId: 'amzn1.ask.skill.one',
                nameByLocale: { 'en-US': 'One' },
                stage: 'development',
              },
            ],
            isTruncated: false,
            nextToken: 'next-1',
          },
          'next-1': {
            skills: [
              {
                skillId: 'amzn1.ask.skill.two',
                nameByLocale: { 'en-US': 'Two' },
                stage: 'development',
              },
            ],
            isTruncated: false,
          },
        },
      },
    })
    const skills = await publisherFor(env).listSkills('VENDOR_1')
    expect(skills.map((skill) => skill.skillId)).toEqual([
      'amzn1.ask.skill.one',
      'amzn1.ask.skill.two',
    ])
    expect(calls(env)).toHaveLength(2)
  })

  it('stops when the same nextToken repeats', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'skills-repeated-token',
      state: { skills: [] },
    })
    const skills = await publisherFor(env).listSkills('VENDOR_1')
    expect(skills).toEqual([])
    const recorded = calls(env)
    expect(recorded).toHaveLength(2)
    expect(recorded[1]?.args).toContain('stuck-token')
  })

  it('caps pagination at 10 pages', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'skills-infinite-pages' })
    const skills = await publisherFor(env).listSkills('VENDOR_1')
    expect(skills.map((skill) => skill.skillId)).toEqual(
      Array.from(
        { length: 10 },
        (_, index) => `amzn1.ask.skill.page-${String(index + 1)}`,
      ),
    )
    const recorded = calls(env)
    expect(recorded).toHaveLength(10)
    expect(recorded[9]?.args).toContain('page-9')
    expect(recorded.some((call) => call.args.includes('page-10'))).toBe(false)
  })

  it('maps auth, ToS, command and invalid payload failures', async () => {
    const dir = tempDir()
    await expectPublisherError(
      publisherFor(fakeEnv(dir, { scenario: 'auth-fail' })).listSkills(
        'VENDOR_1',
      ),
      'ASK_AUTH_REQUIRED',
    )
    await expectPublisherError(
      publisherFor(fakeEnv(dir, { scenario: 'skills-tos-fail' })).listSkills(
        'VENDOR_1',
      ),
      'AMAZON_TOS_REQUIRED',
    )
    await expectPublisherError(
      publisherFor(fakeEnv(dir, { scenario: 'skills-fail' })).listSkills(
        'VENDOR_1',
      ),
      'COMMAND_FAILED',
    )
    await expectPublisherError(
      publisherFor(
        fakeEnv(dir, { scenario: 'invalid-skills-json' }),
      ).listSkills('VENDOR_1'),
      'COMMAND_FAILED',
    )
    await expectPublisherError(
      new AskCliSkillPublisher({
        binary: join(dir, 'missing-ask'),
        profile: 'default',
        env: process.env,
      }).listSkills('VENDOR_1'),
      'ASK_NOT_INSTALLED',
    )
  })

  it('scrubs secrets from listSkills errors', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, { scenario: 'lwa-json-error' })
    const error = await expectPublisherError(
      publisherFor(env).listSkills('VENDOR_1'),
      'COMMAND_FAILED',
    )
    expect(error.message).not.toContain('Atza|')
    expect(error.message).toContain('[redacted]')
  })
})

describe('inspectSkillStatus', () => {
  it('reports a manifest-only status with confirmed remote models as present', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'status-manifest-only',
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const report = await inspectSkillStatus(publisherFor(env), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings(),
    })
    expect(report.inSync).toBe(true)
    expect(report.drift).toEqual([])
    expect(report.status.interactionModels).toEqual({})
    expect(report.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      errors: [],
      invocationName: 'my agent',
    })
  })

  it('keeps manifest-only in-progress and missing models as unknown', async () => {
    const inProgressDir = tempDir()
    const inProgressEnv = fakeEnv(inProgressDir, {
      scenario: 'status-manifest-only',
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 5,
        modelPendingPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const inProgress = await inspectSkillStatus(publisherFor(inProgressEnv), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings(),
    })
    expect(inProgress.status.manifest.status).toBe('IN_PROGRESS')
    expect(inProgress.interactionModels['en-US']).toMatchObject({
      status: 'UNKNOWN',
      invocationName: 'my agent',
    })

    const missingDir = tempDir()
    const missingEnv = fakeEnv(missingDir, {
      scenario: 'model-404',
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        omitInteractionModels: true,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const missing = await inspectSkillStatus(publisherFor(missingEnv), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings(),
    })
    expect(missing.inSync).toBe(false)
    expect(missing.drift.map((item) => item.kind)).toContain('interactionModel')
    expect(missing.interactionModels['en-US']).toMatchObject({
      status: 'UNKNOWN',
      errors: [],
    })
    expect(missing.interactionModels['en-US']?.invocationName).toBeUndefined()
  })

  it('reports multiple manifest-only locales as present or missing', async () => {
    const bothPresent = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: multiLocaleSettings() },
    )
    expect(bothPresent.inSync).toBe(true)
    expect(bothPresent.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(bothPresent.interactionModels['es-ES']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'mi agente',
    })

    const partial = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent' },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: multiLocaleSettings() },
    )
    expect(partial.inSync).toBe(false)
    expect(partial.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(partial.interactionModels['es-ES']).toMatchObject({
      status: 'UNKNOWN',
      errors: [],
    })
    expect(partial.interactionModels['es-ES']?.invocationName).toBeUndefined()
    expect(
      partial.drift.find(
        (item) => item.kind === 'interactionModel' && item.locale === 'es-ES',
      ),
    ).toBeDefined()
  })

  it('keeps manifest-only models present when their invocation name drifts', async () => {
    const report = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'other agent', 'es-ES': 'mi agente' },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: multiLocaleSettings() },
    )
    expect(report.inSync).toBe(false)
    expect(report.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'other agent',
    })
    expect(report.interactionModels['es-ES']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'mi agente',
    })
    expect(
      report.drift.find(
        (item) => item.kind === 'invocationName' && item.locale === 'en-US',
      ),
    ).toBeDefined()
  })

  it('keeps manifest-only models unknown when the manifest is failed or unknown', async () => {
    for (const status of ['FAILED', 'UNKNOWN'] as const) {
      const report = await inspectSkillStatus(
        stubPublisher({
          manifest: {
            status,
            errors: status === 'FAILED' ? ['Manifest build failed'] : [],
          },
          locales: ['en-US'],
          invocationNames: { 'en-US': 'my agent' },
        }),
        { skillId: 'amzn1.ask.skill.fake', settings: settings() },
      )
      expect(report.status.manifest.status).toBe(status)
      expect(report.interactionModels['en-US']).toMatchObject({
        status: 'UNKNOWN',
        errors: [],
        invocationName: 'my agent',
      })
    }
  })

  it('ignores extra in-progress locales and failed enabled locales for presence', async () => {
    const extraLocale = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent' },
        interactionModels: {
          'es-ES': { status: 'IN_PROGRESS', errors: [] },
        },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: settings() },
    )
    expect(extraLocale.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(extraLocale.interactionModels['es-ES']).toMatchObject({
      status: 'IN_PROGRESS',
    })
    expect(extraLocale.inSync).toBe(false)
    expect(extraLocale.drift.map((item) => item.kind)).toContain('extraLocale')

    const failedLocale = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
        interactionModels: {
          'es-ES': { status: 'FAILED', errors: ['Model build failed'] },
        },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: multiLocaleSettings() },
    )
    expect(failedLocale.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(failedLocale.interactionModels['es-ES']).toMatchObject({
      status: 'FAILED',
      errors: ['Model build failed'],
      invocationName: 'mi agente',
    })
  })

  it('keeps omitted locales unknown while another enabled model is in progress', async () => {
    const report = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
        interactionModels: {
          'es-ES': { status: 'IN_PROGRESS', errors: [] },
        },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: multiLocaleSettings() },
    )
    expect(report.interactionModels['en-US']).toMatchObject({
      status: 'UNKNOWN',
      invocationName: 'my agent',
    })
    expect(report.interactionModels['es-ES']).toMatchObject({
      status: 'IN_PROGRESS',
    })
  })

  it('reports an in-sync remote skill', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const report = await inspectSkillStatus(publisherFor(env), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings(),
    })
    expect(report.inSync).toBe(true)
    expect(report.drift).toEqual([])
    expect(report.enabledForTesting).toBe(true)
    expect(report.status.manifest.status).toBe('SUCCEEDED')
    expect(report.interactionModels['en-US']).toMatchObject({
      status: 'SUCCEEDED',
      invocationName: 'my agent',
    })
  })

  it('reports a missing remote interaction model as drift', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      scenario: 'model-404',
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const report = await inspectSkillStatus(publisherFor(env), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings(),
    })
    expect(report.inSync).toBe(false)
    expect(report.drift.map((item) => item.kind)).toContain('interactionModel')
    const item = report.drift.find((entry) => entry.kind === 'interactionModel')
    expect(item?.message).toBe(
      'Interaction model for en-US is missing remotely.',
    )
    expect(item?.message).not.toContain('aata skill deploy')
  })

  it('detects missing local locales', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const report = await inspectSkillStatus(publisherFor(env), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings({
        enabledLocales: ['en-US', 'es-ES'],
        defaultLocale: 'en-US',
      }),
    })
    expect(report.inSync).toBe(false)
    expect(report.drift.map((item) => item.kind)).toContain('missingLocale')
  })

  it('detects endpoint, certificate, locale, invocation and enablement drift', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'other agent', 'es-ES': 'mi agente' },
        endpointUrl: 'https://old.example.test/alexa',
        sslCertificateType: 'Trusted',
        enabled: false,
      },
    })
    const report = await inspectSkillStatus(publisherFor(env), {
      skillId: 'amzn1.ask.skill.fake',
      settings: settings({
        enabledLocales: ['en-US'],
        defaultLocale: 'en-US',
      }),
    })
    expect(report.inSync).toBe(false)
    const kinds = report.drift.map((item) => item.kind)
    expect(kinds).toContain('endpointUrl')
    expect(kinds).toContain('sslCertificateType')
    expect(kinds).toContain('extraLocale')
    expect(kinds).toContain('invocationName')
    expect(kinds).toContain('enablement')
  })
})

describe('interaction model drift detection', () => {
  it('ignores ordering, empty arrays and Amazon-managed metadata', async () => {
    const local = localLanguageModel('en-US')
    const remoteIntents = [...local.intents].reverse().map((intent) => {
      const samples = intent.samples ?? []
      const slots = intent.slots ?? []
      return {
        name: intent.name,
        ...(slots.length > 0 ? { slots } : {}),
        ...(samples.length > 0
          ? {
              samples: [
                ...samples.slice().reverse(),
                `  ${samples[0] ?? ''}  `,
              ],
            }
          : {}),
        dialog: { prompts: [] },
      }
    })
    const remote = {
      invocationName: 'my agent',
      version: '1',
      description: 'Amazon-managed metadata',
      _links: { self: { href: 'https://example.test/model' } },
      intents: remoteIntents,
      types: local.types,
    } as unknown as RemoteLanguageModel
    const report = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        languageModels: { 'en-US': remote },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: settings() },
    )
    expect(report.inSync).toBe(true)
    expect(report.drift).toEqual([])
  })

  it('reports missing intents and stale sample counts', async () => {
    const local = localLanguageModel('en-US')
    const localSamples = findIntent(local, 'AskAgentIntent').samples ?? []
    const remote: RemoteLanguageModel = {
      ...local,
      intents: local.intents
        .filter(
          (intent) =>
            intent.name !== 'AMAZON.YesIntent' &&
            intent.name !== 'AMAZON.NoIntent',
        )
        .map((intent) =>
          intent.name === 'AskAgentIntent'
            ? { ...intent, samples: localSamples.slice(0, 4) }
            : intent,
        ),
    }
    const report = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        languageModels: { 'en-US': remote },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: settings() },
    )
    expect(report.inSync).toBe(false)
    const item = report.drift.find(
      (entry) => entry.kind === 'interactionModel' && entry.locale === 'en-US',
    )
    expect(item).toBeDefined()
    expect(item?.message).toContain(
      'Interaction model for en-US is out of sync',
    )
    expect(item?.message).toContain(
      'missing intents: AMAZON.NoIntent, AMAZON.YesIntent',
    )
    expect(item?.message).toContain(
      `AskAgentIntent samples: 4 remote vs ${String(localSamples.length)} local`,
    )
    expect(item?.message).not.toContain('aata skill deploy')
    expect(item?.message).toMatch(/out of sync \(.+\)\.$/)
  })

  it('detects slot type mismatches and custom type drift', async () => {
    const local = localLanguageModel('en-US')
    const slotRemote: RemoteLanguageModel = {
      ...local,
      intents: local.intents.map((intent) =>
        intent.name === 'AskAgentIntent'
          ? {
              ...intent,
              ...(intent.slots !== undefined
                ? {
                    slots: intent.slots.map((slot) => ({
                      ...slot,
                      type: 'AMAZON.Person',
                    })),
                  }
                : {}),
            }
          : intent,
      ),
    }
    const slotReport = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        languageModels: { 'en-US': slotRemote },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: settings() },
    )
    expect(slotReport.inSync).toBe(false)
    const slotItem = slotReport.drift.find(
      (entry) => entry.kind === 'interactionModel' && entry.locale === 'en-US',
    )
    expect(slotItem?.message).toContain(
      'AskAgentIntent slot query type AMAZON.Person remote vs AMAZON.SearchQuery local',
    )

    const typesRemote: RemoteLanguageModel = {
      ...local,
      types: [
        {
          name: 'ColorType',
          values: [
            { name: { value: 'blue' } },
            { name: { value: 'red', synonyms: ['crimson'] } },
          ],
        },
      ],
    }
    const typesReport = await inspectSkillStatus(
      stubPublisher({
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        languageModels: { 'en-US': typesRemote },
      }),
      { skillId: 'amzn1.ask.skill.fake', settings: settings() },
    )
    expect(typesReport.inSync).toBe(false)
    const typesItem = typesReport.drift.find(
      (entry) => entry.kind === 'interactionModel' && entry.locale === 'en-US',
    )
    expect(typesItem?.message).toContain('extra types: ColorType')
  })
})

describe('AskCliSkillPublisher.getInteractionModel', () => {
  it('parses the remote language model and delegates invocation name', async () => {
    const dir = tempDir()
    const local = localLanguageModel('en-US')
    const remote: RemoteLanguageModel = {
      invocationName: 'my agent',
      intents: local.intents.slice(0, 3),
      types: [{ name: 'ColorType', values: [{ name: { value: 'red' } }] }],
    }
    const env = fakeEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        interactionModels: { 'en-US': remote },
      },
    })
    const publisher = publisherFor(env)
    expect(
      await publisher.getInteractionModel?.('amzn1.ask.skill.fake', 'en-US'),
    ).toEqual(remote)
    expect(
      await publisher.getInteractionModelInvocationName(
        'amzn1.ask.skill.fake',
        'en-US',
      ),
    ).toBe('my agent')
    const modelCalls = calls(env).filter(
      (call) => call.args[1] === 'get-interaction-model',
    )
    expect(modelCalls).toHaveLength(2)
    expect(modelCalls[0]?.args).toEqual([
      'smapi',
      'get-interaction-model',
      '--skill-id',
      'amzn1.ask.skill.fake',
      '--stage',
      'development',
      '--locale',
      'en-US',
      '--profile',
      'default',
    ])
  })

  it('stores uploaded interaction models in the fake ASK state', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
      },
    })
    const local = localLanguageModel('en-US')
    const publisher = publisherFor(env)
    await publisher.updateInteractionModel(
      'amzn1.ask.skill.fake',
      'en-US',
      JSON.stringify({ interactionModel: { languageModel: local } }),
    )
    const stored = fakeState(env)['interactionModels'] as
      Record<string, unknown> | undefined
    expect(stored?.['en-US']).toEqual(local)
    expect(
      await publisher.getInteractionModel?.('amzn1.ask.skill.fake', 'en-US'),
    ).toEqual(local)
  })
})
