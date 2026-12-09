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
  type SkillPackageSettings,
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

    const recorded = calls(env)
    const commands = recorded.map((call) => call.args[1])
    expect(commands).toContain('create-skill-for-vendor')
    expect(commands).not.toContain('update-skill-manifest')
    expect(
      commands.filter((command) => command === 'update-interaction-model'),
    ).toHaveLength(2)
    expect(commands).toContain('set-skill-enablement')

    const createCall = recorded.find(
      (call) => call.args[1] === 'create-skill-for-vendor',
    )
    const manifest = JSON.parse(
      createCall?.tempFiles[0]?.contents ?? 'null',
    ) as {
      apis: {
        custom: {
          endpoint: { uri: string; sslCertificateType: string }
        }
      }
    }
    expect(manifest.apis.custom.endpoint.uri).toBe(
      'https://voice.example.test/alexa',
    )
    expect(manifest.apis.custom.endpoint.sslCertificateType).toBe('Wildcard')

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
    const commands = calls(env).map((call) => call.args[1])
    expect(commands).toContain('update-skill-manifest')
    expect(commands).not.toContain('create-skill-for-vendor')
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

describe('inspectSkillStatus', () => {
  it('reports an in-sync remote skill', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        statusPolls: 0,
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

  it('detects missing local locales', async () => {
    const dir = tempDir()
    const env = fakeEnv(dir, {
      state: {
        statusPolls: 0,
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
        statusPolls: 0,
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
