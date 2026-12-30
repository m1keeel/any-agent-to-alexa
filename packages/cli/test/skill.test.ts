import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
  SkillPublisherError,
  type AlexaSkillPublisher,
} from '@any-agent-alexa/alexa-skill'
import {
  runSkillAuth,
  runSkillDeploy,
  runSkillList,
  runSkillStatus,
  type SkillDeployCommandOptions,
} from '../src/commands/skill.js'
import {
  loadSetupState,
  makeSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import {
  PLACEHOLDER_ENDPOINT_MESSAGE,
  ensureEndpointUrl,
} from '../src/setup/skill.js'
import type { JsonRecord } from '../src/setup/planner.js'
import type { CliIo } from '../src/ui/output.js'
import {
  captureIo,
  readConfig,
  scriptedPrompt,
  stubSelect,
  writeCliConfig,
} from './helpers.js'

const fixture = fileURLToPath(
  new URL('../../../tests/fixtures/fake-ask.mjs', import.meta.url),
)

const dirs: string[] = []

function testDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aata-cli-skill-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function fakeAskEnv(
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

function publishingFor(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    provider: 'ask-cli',
    binary: fixture,
    profile: 'default',
    buildPollIntervalMs: 500,
    buildTimeoutMs: 10_000,
    ...overrides,
  }
}

interface AskCall {
  args: string[]
  tempFiles: Array<{ contents?: string }>
}

function askCalls(env: NodeJS.ProcessEnv): AskCall[] {
  const path = env['AATA_FAKE_ASK_LOG']
  if (path === undefined || !existsSync(path)) {
    return []
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AskCall)
}

function deployOptions(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  options: SkillDeployCommandOptions = {},
): SkillDeployCommandOptions {
  let clock = 0
  return {
    yes: true,
    json: true,
    io,
    interactive: false,
    skillEnv: env,
    skillSleep: async (milliseconds: number) => {
      clock += milliseconds
    },
    skillNow: () => clock,
    ...options,
  }
}

function fakePublisher(
  overrides: Partial<AlexaSkillPublisher> = {},
): AlexaSkillPublisher {
  return {
    kind: 'fake',
    healthcheck: async () => ({ ok: true, version: '2.30.0' }),
    listVendors: async () => [
      { id: 'VENDOR_1', name: 'Fake Vendor', roles: [] },
    ],
    listSkills: async () => [],
    createSkill: async () => ({ skillId: 'amzn1.ask.skill.fake' }),
    updateManifest: async () => undefined,
    updateInteractionModel: async () => undefined,
    getSkillStatus: async () => ({
      manifest: { status: 'SUCCEEDED', errors: [] },
      interactionModels: { 'en-US': { status: 'SUCCEEDED', errors: [] } },
    }),
    enableForTesting: async () => undefined,
    getEnablementStatus: async () => true,
    getManifestSummary: async () => ({
      endpointUrl: 'https://voice.example.test/alexa',
      sslCertificateType: 'Wildcard',
      locales: ['en-US'],
    }),
    getInteractionModelInvocationName: async () => 'my agent',
    ...overrides,
  }
}

function setupStateWith(draft: JsonRecord) {
  return makeSetupState({
    stage: 'local_ready',
    draft,
    allowedUserIds: [],
  })
}

function minimalDraft(options: {
  dir: string
  endpointUrl?: string
}): JsonRecord {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 3456 },
    localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
    alexa: {
      defaultLocale: 'en-US',
      enabledLocales: ['en-US'],
      invocationNames: {},
      ...(options.endpointUrl !== undefined
        ? { endpointUrl: options.endpointUrl }
        : {}),
      publishing: publishingFor(),
    },
    storage: { dbPath: join(options.dir, 'bridge.db') },
    defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
    agents: {
      claude: {
        driver: 'generic-cli',
        displayName: 'Claude',
        aliases: ['claude'],
        enabled: true,
        driverConfig: {
          command: process.execPath,
          argsTemplate: ['-e', 'console.log(process.argv[1])', '{{prompt}}'],
        },
      },
    },
    workspaces: {},
  }
}

function writeSetupJson(dir: string, draft: JsonRecord): string {
  const path = join(dir, 'setup.json')
  writeFileSync(path, serializeSetupState(setupStateWith(draft)))
  return path
}

describe('aata skill auth', () => {
  it('reports authenticated vendors with a fake ask binary', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, { publishing: publishingFor() })
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'ready',
      data: {
        profile: 'default',
        vendors: [{ id: 'VENDOR_1', name: 'Fake Vendor' }],
      },
    })
  })

  it('never installs ask-cli or opens auth in --yes mode', async () => {
    const dir = testDir()
    const calls: string[][] = []
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath: join(dir, 'config.json'),
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => false,
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(calls).toEqual([])
  })

  it('confirms install and login before running foreground commands', async () => {
    const dir = testDir()
    const calls: string[][] = []
    let installed = false
    let vendorCalls = 0
    const publisher = fakePublisher({
      listVendors: async () => {
        vendorCalls += 1
        if (vendorCalls === 1) {
          throw new SkillPublisherError(
            'ASK_AUTH_REQUIRED',
            'ask-cli authentication expired',
          )
        }
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
    })
    const capture = captureIo()
    const skillEnv = { ...process.env, AATA_TEST_SKILL_ENV: 'custom' }
    const envs: Array<string | undefined> = []
    const code = await runSkillAuth({
      configPath: join(dir, 'config.json'),
      io: capture.io,
      prompt: scriptedPrompt({ confirm: () => true }),
      interactive: true,
      noBrowser: true,
      skillEnv,
      skillIsAvailable: (binary) => (binary === 'npm' ? true : installed),
      skillRunCommand: async (command, args, options) => {
        calls.push([command, ...args])
        envs.push(options?.env?.['AATA_TEST_SKILL_ENV'])
        if (command === 'npm') {
          installed = true
        }
        return 0
      },
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    expect(calls).toEqual([
      ['npm', 'install', '-g', 'ask-cli'],
      ['ask', 'configure', '--profile', 'default', '--no-browser'],
    ])
    expect(envs).toEqual(['custom', 'custom'])
    expect(capture.out.join('\n')).toContain('VENDOR_1')
  })

  it('offers ask configure when ask-cli reports a missing cli_config file', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'cli-config-missing' })
    const configPath = writeCliConfig(dir, { publishing: publishingFor() })
    const calls: string[][] = []
    const confirmations: string[] = []
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath,
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({
        confirm: (options) => {
          confirmations.push(options.message)
          return true
        },
      }),
      interactive: true,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(code).toBe(1)
    expect(confirmations.join('\n')).toContain(
      'ask configure --profile default',
    )
    expect(calls).toEqual([[fixture, 'configure', '--profile', 'default']])
    const payload = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(payload.error.code).toBe('ASK_AUTH_REQUIRED')
    expect(payload.error.message).not.toContain('\n    at ')
  })

  it('reports pending Amazon Developer ToS registration', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'tos-fail' })
    const configPath = writeCliConfig(dir, { publishing: publishingFor() })
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(payload.error.code).toBe('AMAZON_TOS_REQUIRED')
    expect(payload.error.message).toContain('https://developer.amazon.com/')
  })
  it('declines npm install without spawning a process', async () => {
    const dir = testDir()
    const calls: string[][] = []
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({ confirm: () => false }),
      interactive: true,
      skillIsAvailable: (binary) => binary === 'npm',
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(calls).toEqual([])
  })

  it('declines ask configure without launching a browser flow', async () => {
    const dir = testDir()
    const calls: string[][] = []
    const publisher = fakePublisher({
      listVendors: async () => {
        throw new SkillPublisherError('ASK_AUTH_REQUIRED', 'expired')
      },
    })
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({ confirm: () => false }),
      interactive: true,
      skillIsAvailable: () => true,
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_AUTH_REQUIRED' },
    })
    expect(calls).toEqual([])
  })

  it('returns config errors instead of swallowing them', async () => {
    const dir = testDir()
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, '{not json')
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'CONFIG_INVALID_JSON' },
    })
  })

  it('returns an invalid config error even when setup.json exists', async () => {
    const dir = testDir()
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, '{not json')
    writeSetupJson(dir, minimalDraft({ dir }))
    const capture = captureIo()
    const code = await runSkillAuth({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'CONFIG_INVALID_JSON' },
    })
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked config instead of swallowing the error',
    async () => {
      const dir = testDir()
      const configPath = join(dir, 'config.json')
      symlinkSync(join(dir, 'missing.json'), configPath)
      const capture = captureIo()
      const code = await runSkillAuth({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      })
      expect(code).toBe(1)
      expect(parseJson(capture.out)).toMatchObject({
        error: { code: 'CONFIG_SYMLINK_REFUSED' },
      })
    },
  )
})

describe('aata skill list', () => {
  it('works before setup init and stays read-only', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        skills: [
          {
            skillId: 'amzn1.ask.skill.dev',
            nameByLocale: { 'en-US': 'Dev Skill', 'es-ES': 'Habilidad' },
            stage: 'development',
            lastUpdated: '2026-12-24T12:00:00Z',
            apis: ['custom'],
          },
          {
            skillId: 'amzn1.ask.skill.prod',
            nameByLocale: { 'en-US': 'Prod Skill' },
            stage: 'live',
            apis: ['custom'],
          },
        ],
      },
    })
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    const code = await runSkillList({
      configPath,
      binary: fixture,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'ready',
      actions: [],
      changed: false,
      configPath,
      data: {
        profile: 'default',
        binary: fixture,
        vendorId: 'VENDOR_1',
        stage: 'development',
        skills: [
          {
            skillId: 'amzn1.ask.skill.dev',
            nameByLocale: { 'en-US': 'Dev Skill', 'es-ES': 'Habilidad' },
            stage: 'development',
            lastUpdated: '2026-12-24T12:00:00Z',
          },
        ],
      },
    })
    expect(existsSync(configPath)).toBe(false)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    const recorded = askCalls(env)
    expect(
      recorded.filter((call) => call.args.includes('--version')),
    ).toHaveLength(1)
    expect(
      recorded.findIndex((call) => call.args.includes('--version')),
    ).toBeLessThan(
      recorded.findIndex((call) => call.args.includes('get-vendor-list')),
    )
    expect(
      recorded.some((call) => call.args.includes('list-skills-for-vendor')),
    ).toBe(true)
    expect(
      recorded.some(
        (call) => call.args[0] === 'configure' || call.args[0] === 'npm',
      ),
    ).toBe(false)
  })

  it('checks publisher health before vendor discovery and skips redundant healthchecks', async () => {
    const dir = testDir()
    const events: string[] = []
    const publisher = fakePublisher({
      healthcheck: async () => {
        events.push('healthcheck')
        return { ok: true, version: '2.30.0' }
      },
      listVendors: async () => {
        events.push('listVendors')
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
      listSkills: async () => {
        events.push('listSkills')
        return []
      },
    })
    const capture = captureIo()
    const code = await runSkillList({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    expect(events).toEqual(['healthcheck', 'listVendors', 'listSkills'])
  })

  it('reports an empty development-stage list in human output', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { state: { skills: [] } })
    const capture = captureIo()
    const code = await runSkillList({
      configPath: join(dir, 'config.json'),
      binary: fixture,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(capture.out.join('\n')).toContain(
      'No development-stage Alexa skills found for vendor VENDOR_1.',
    )
    expect(capture.out.join('\n')).not.toContain('"status"')
  })

  it('prints skill IDs, names and lastUpdated in human output', async () => {
    const dir = testDir()
    const publisher = fakePublisher({
      listSkills: async () => [
        {
          skillId: 'amzn1.ask.skill.dev',
          nameByLocale: { 'en-US': 'Dev Skill', 'es-ES': 'Habilidad' },
          stage: 'development',
          lastUpdated: '2026-12-24T12:00:00Z',
        },
        {
          skillId: 'amzn1.ask.skill.nodate',
          nameByLocale: {},
          stage: 'development',
        },
      ],
    })
    const capture = captureIo()
    const code = await runSkillList({
      configPath: join(dir, 'config.json'),
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const lines = capture.out.join('\n')
    expect(lines).toContain('amzn1.ask.skill.dev')
    expect(lines).toContain('Dev Skill (en-US)')
    expect(lines).toContain('Habilidad (es-ES)')
    expect(lines).toContain('2026-12-24T12:00:00Z')
    expect(lines).toContain('amzn1.ask.skill.nodate')
    expect(lines).toContain('(no name)')
  })

  it('fails closed on an invalid existing config', async () => {
    const dir = testDir()
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, '{not json')
    const capture = captureIo()
    const code = await runSkillList({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => {
        throw new Error('must not check ask-cli')
      },
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'CONFIG_INVALID_JSON' },
    })
  })

  it('reports ambiguous vendors and honors --vendor-id', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'multi-vendor' })
    const configPath = writeCliConfig(dir, { publishing: publishingFor() })
    const capture = captureIo()
    const code = await runSkillList({
      configPath,
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({
        select: () => {
          throw new Error('must not prompt in --json mode')
        },
      }),
      interactive: true,
      skillEnv: env,
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string }
      data: { vendors: Array<{ id: string }> }
    }
    expect(payload.error.code).toBe('VENDOR_AMBIGUOUS')
    expect(payload.data.vendors.map((vendor) => vendor.id)).toEqual([
      'VENDOR_1',
      'VENDOR_2',
    ])

    const selected = captureIo()
    const selectedCode = await runSkillList({
      configPath,
      vendorId: 'VENDOR_2',
      binary: fixture,
      json: true,
      io: selected.io,
      interactive: false,
      skillEnv: env,
    })
    expect(selectedCode).toBe(0)
    const selectedPayload = parseJson(selected.out) as {
      data: { vendorId: string; skills: unknown[] }
    }
    expect(selectedPayload.data.vendorId).toBe('VENDOR_2')
    expect(selectedPayload.data.skills).toHaveLength(1)
    const listCall = askCalls(env)
      .filter((call) => call.args.includes('list-skills-for-vendor'))
      .at(-1)
    expect(listCall?.args).not.toContain('--vendor-id')
    expect(listCall?.args).toEqual(
      expect.arrayContaining([
        'list-skills-for-vendor',
        '--profile',
        'default',
      ]),
    )
  })

  it('fails closed when ask-cli is missing without prompting to install', async () => {
    const dir = testDir()
    const calls: string[][] = []
    const capture = captureIo()
    const code = await runSkillList({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({
        confirm: () => {
          throw new Error('must not prompt')
        },
      }),
      interactive: true,
      skillIsAvailable: () => false,
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
      skillPublisherFactory: () => {
        throw new Error('must not create a publisher')
      },
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(calls).toEqual([])
  })

  it('reports auth errors without running ask configure', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'auth-fail' })
    const configPath = writeCliConfig(dir, { publishing: publishingFor() })
    const calls: string[][] = []
    const capture = captureIo()
    const code = await runSkillList({
      configPath,
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({
        confirm: () => {
          throw new Error('must not prompt')
        },
      }),
      interactive: true,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillRunCommand: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(payload.error.code).toBe('ASK_AUTH_REQUIRED')
    expect(payload.error.message).toContain('aata skill auth')
    expect(calls).toEqual([])
    expect(askCalls(env).some((call) => call.args[0] === 'configure')).toBe(
      false,
    )
  })

  it('fails closed when the publisher healthcheck fails before vendor discovery', async () => {
    const dir = testDir()
    let listVendorsCalls = 0
    const publisher = fakePublisher({
      healthcheck: async () => ({ ok: false, detail: 'broken ask binary' }),
      listVendors: async () => {
        listVendorsCalls += 1
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
    })
    const capture = captureIo()
    const code = await runSkillList({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(listVendorsCalls).toBe(0)
  })
})

describe('aata skill deploy', () => {
  it('updates an existing skill and persists config atomically', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Trusted',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(env, capture.io, { sslCert: 'Trusted' }),
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      data: Record<string, unknown>
      backupPaths?: string[]
    }
    expect(payload).toMatchObject({
      status: 'ready',
      changed: true,
      data: {
        mode: 'config',
        action: 'updated',
        skillId: 'amzn1.ask.skill.fake',
        vendorId: 'VENDOR_1',
        sslCertificateType: 'Trusted',
        enabledForTesting: true,
      },
    })
    expect(payload.backupPaths?.every((path) => existsSync(path))).toBe(true)
    const config = readConfig(configPath) as {
      alexa: {
        applicationId: string
        endpointUrl: string
        sslCertificateType: string
        publishing: Record<string, unknown>
      }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.fake')
    expect(config.alexa.endpointUrl).toBe('https://voice.example.test/alexa')
    expect(config.alexa.sslCertificateType).toBe('Trusted')
    expect(config.alexa.publishing).toMatchObject({
      profile: 'default',
      vendorId: 'VENDOR_1',
      binary: fixture,
    })
    const recorded = askCalls(env)
    const commands = recorded.map((call) => call.args[1])
    expect(commands).toContain('update-skill-manifest')
    expect(commands).toContain('set-interaction-model')
    expect(commands).not.toContain('update-interaction-model')
    expect(commands).not.toContain('create-skill-for-vendor')
    const updateCall = recorded.find(
      (call) => call.args[1] === 'update-skill-manifest',
    )
    const updatePayload = JSON.parse(
      updateCall?.tempFiles[0]?.contents ?? 'null',
    ) as { manifest: { manifestVersion: string } }
    expect(updatePayload.manifest.manifestVersion).toBe('1.0')
    const skillPackage = JSON.parse(
      readFileSync(join(dir, 'skill-package', 'skill.json'), 'utf8'),
    ) as {
      apis: { custom: { endpoint: { sslCertificateType: string } } }
    }
    expect(skillPackage.apis.custom.endpoint.sslCertificateType).toBe('Trusted')
  })

  it('creates a skill from setup.json and advances the setup stage', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    writeSetupJson(
      dir,
      minimalDraft({
        dir,
        endpointUrl: 'https://voice.example.test/alexa',
      }),
    )
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath: join(dir, 'config.json'),
      ...deployOptions(env, capture.io),
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: Record<string, unknown>
      nextSteps: string[]
    }
    expect(payload.data).toMatchObject({
      mode: 'setup',
      action: 'created',
      skillId: 'amzn1.ask.skill.fake',
    })
    const deployNext = payload.nextSteps.join('\n')
    expect(deployNext).toContain(
      `aata --config ${join(dir, 'config.json')} setup pair --timeout 180 --json`,
    )
    expect(deployNext).toContain(
      `aata --config ${join(dir, 'config.json')} setup --resume --user-id <id> --yes --json`,
    )

    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.applicationId).toBe('amzn1.ask.skill.fake')
    expect(state?.stage).toBe('console_ready')
    expect(state?.draft).toMatchObject({
      alexa: {
        applicationId: 'amzn1.ask.skill.fake',
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        publishing: { profile: 'default', vendorId: 'VENDOR_1' },
      },
    })
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(true)
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    const createCall = askCalls(env).find(
      (call) => call.args[1] === 'create-skill-for-vendor',
    )
    expect(createCall?.args).not.toContain('--vendor-id')
    const createPayload = JSON.parse(
      createCall?.tempFiles[0]?.contents ?? 'null',
    ) as { vendorId: string; manifest: { manifestVersion: string } }
    expect(createPayload.vendorId).toBe('VENDOR_1')
    expect(createPayload.manifest.manifestVersion).toBe('1.0')
  })

  it('prints a plan for --dry-run without SMAPI or disk writes', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const before = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      dryRun: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'planned',
      changed: false,
      data: {
        action: 'update',
        skillId: 'amzn1.ask.skill.fake',
        stage: 'development',
        enableForTesting: true,
      },
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(askCalls(env)).toEqual([])
  })

  it('rejects an invalid endpoint even in --dry-run', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      dryRun: true,
      endpointUrl: 'http://insecure.example.test/alexa',
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_REQUIRED' },
    })
    expect(askCalls(env)).toEqual([])

    const loopbackCapture = captureIo()
    const loopbackCode = await runSkillDeploy({
      configPath,
      dryRun: true,
      endpointUrl: 'https://localhost/alexa',
      json: true,
      io: loopbackCapture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(loopbackCode).toBe(1)
    expect(parseJson(loopbackCapture.out)).toMatchObject({
      error: { code: 'ENDPOINT_INVALID' },
    })
  })

  it('rejects a loopback endpoint before ask-cli in non-dry-run mode', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      endpointUrl: 'https://localhost/alexa',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: {
        code: 'ENDPOINT_INVALID',
        message:
          'endpointUrl must be a publicly reachable HTTPS host, not a loopback address',
      },
    })
    expect(askCalls(env)).toEqual([])
  })

  it('normalizes a trailing-slash endpoint in --dry-run human output', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      dryRun: true,
      endpointUrl: 'https://voice.example.test/alexa/',
      json: false,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(capture.err.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://voice.example.test/alexa',
    )
    expect(capture.err.join('\n')).toContain(
      'Endpoint: https://voice.example.test/alexa',
    )
    expect(askCalls(env)).toEqual([])
  })

  it('supports interactive plan confirmation and human output', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      io: capture.io,
      prompt: scriptedPrompt({ confirm: () => true }),
      interactive: true,
      skillEnv: env,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    const output = capture.out.join('\n')
    expect(output).toContain('Updated Alexa skill amzn1.ask.skill.fake.')
    expect(output).toContain('Testing: enabled')
  })

  it('cancels interactive deployment when the plan is declined', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      io: capture.io,
      prompt: scriptedPrompt({ confirm: () => false }),
      interactive: true,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(capture.out.join('\n')).toContain('Cancelled. No changes were made.')
    expect(askCalls(env)).toEqual([])
  })

  it('prompts for an endpoint with a Tailscale suggestion', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      publishing: publishingFor(),
    })
    const prompt = scriptedPrompt({
      confirm: () => true,
      text: (options) => options.defaultValue ?? null,
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      io: capture.io,
      prompt,
      interactive: true,
      skillEnv: env,
      skillDetectTunnel: async () => ({
        kind: 'tailscale',
        suggestedEndpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
        suggestedSslCertificateType: 'Trusted',
        funnelActive: false,
        startCommand: 'tailscale funnel 3456',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
      }),
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(prompt.notes.join('\n')).toContain(
      'Tailscale MagicDNS: https://my-mac.tail1234.ts.net/alexa',
    )
    const config = readConfig(configPath) as {
      alexa: { endpointUrl: string }
    }
    expect(config.alexa.endpointUrl).toBe(
      'https://my-mac.tail1234.ts.net/alexa',
    )
  })

  it('prompts for an endpoint with a Cloudflare fallback hint', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      publishing: publishingFor(),
    })
    const prompt = scriptedPrompt({
      confirm: () => true,
      text: () => 'https://voice.example.test/alexa',
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      io: capture.io,
      prompt,
      interactive: true,
      skillEnv: env,
      skillDetectTunnel: async () => ({
        kind: 'none',
        suggestedSslCertificateType: 'Wildcard',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
        tailscaleFallbackCommand: 'tailscale funnel 3456',
        tailscaleInstalled: false,
      }),
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(prompt.notes.join('\n')).toContain(
      'cloudflared tunnel --url http://127.0.0.1:3456',
    )
  })

  it('lets the user select among multiple vendors', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'multi-vendor' })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      io: capture.io,
      prompt: scriptedPrompt({
        confirm: () => true,
        select: stubSelect('VENDOR_2'),
      }),
      interactive: true,
      skillEnv: env,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      alexa: { publishing: Record<string, unknown> }
    }
    expect(config.alexa.publishing.vendorId).toBe('VENDOR_2')
  })

  it('reports a persistence failure after SMAPI success', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    writeFileSync(join(dir, 'skill-package'), 'not a directory')
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(env, capture.io),
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(payload.error.code).toBe('SKILL_PERSIST_FAILED')
    expect(payload.error.message).toContain('amzn1.ask.skill.fake')
    expect(
      askCalls(env).some((call) => call.args[1] === 'update-skill-manifest'),
    ).toBe(true)
  })

  it('rejects the endpoint placeholder in --dry-run', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      dryRun: true,
      endpointUrl: SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_REQUIRED' },
    })
    expect(askCalls(env)).toEqual([])
  })

  it('fails closed without an endpoint in non-interactive mode', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(env, capture.io, {
        skillDetectTunnel: async () => ({
          kind: 'none',
          suggestedSslCertificateType: 'Wildcard',
          cloudflareFallbackCommand:
            'cloudflared tunnel --url http://127.0.0.1:3456',
          tailscaleFallbackCommand: 'tailscale funnel 3456',
          tailscaleInstalled: false,
        }),
      }),
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_REQUIRED' },
    })
    expect(askCalls(env)).toEqual([])
  })

  it('never installs ask-cli in --yes mode', async () => {
    const dir = testDir()
    const calls: string[][] = []
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(process.env, capture.io, {
        skillIsAvailable: () => false,
        skillRunCommand: async (command, args) => {
          calls.push([command, ...args])
          return 0
        },
      }),
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(calls).toEqual([])
  })

  it('requires --yes for non-interactive mutation', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir)
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'needs_confirmation',
    })
    expect(askCalls(env)).toEqual([])
  })

  it('reports ambiguous vendor IDs with the candidate list', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'multi-vendor' })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(env, capture.io),
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string }
      data: { vendors: Array<{ id: string }> }
    }
    expect(payload.error.code).toBe('VENDOR_AMBIGUOUS')
    expect(payload.data.vendors.map((vendor) => vendor.id)).toEqual([
      'VENDOR_1',
      'VENDOR_2',
    ])
  })
})

describe('skillId change allowedUserIds warnings', () => {
  it('warns and recommends re-pairing when deploy changes the skillId', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.old',
      allowedUserIds: ['amzn1.ask.account.existing'],
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      ...deployOptions(env, capture.io, {
        skillId: 'amzn1.ask.skill.new',
      }),
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: Record<string, unknown>
      nextSteps: string[]
    }
    expect(payload.data.rePairRecommended).toBe(true)
    expect(payload.nextSteps[0]).toBe(
      `Re-pair your Alexa userId for the new skill: run "aata --config ${configPath} setup pair --timeout 180" and add it with "aata --config ${configPath} security users add <userId>".`,
    )

    const unchanged = captureIo()
    const unchangedCode = await runSkillDeploy({
      configPath,
      ...deployOptions(env, unchanged.io, {
        skillId: 'amzn1.ask.skill.new',
      }),
    })
    expect(unchangedCode).toBe(0)
    const unchangedPayload = parseJson(unchanged.out) as {
      data: Record<string, unknown>
      nextSteps: string[]
    }
    expect(unchangedPayload.data.rePairRecommended).toBeUndefined()
    expect(unchangedPayload.nextSteps.join('\n')).not.toContain('Re-pair')
  })

  it('prints the warning in human output when deploy changes the skillId', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.old',
      allowedUserIds: ['amzn1.ask.account.existing'],
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillDeploy({
      configPath,
      yes: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillSleep: async () => undefined,
      skillNow: () => 0,
      skillId: 'amzn1.ask.skill.new',
    })
    expect(code).toBe(0)
    const output = capture.out.join('\n')
    expect(output).toContain(
      'Warning: Alexa userIds are unique per skill. Your existing allowedUserIds were paired with a different skill and will be rejected (HTTP 403) until you re-pair.',
    )
    expect(output).toContain(
      `Re-pair your Alexa userId for the new skill: run "aata --config ${configPath} setup pair --timeout 180" and add it with "aata --config ${configPath} security users add <userId>".`,
    )
  })
})

describe('aata skill status', () => {
  it('reports an in-sync skill', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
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
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'ready',
      data: { inSync: true, enabledForTesting: true, failed: false },
    })
  })

  it('maps a remote 404 to an actionable SKILL_NOT_FOUND error', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, { scenario: 'status-404' })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.missing',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      status: string
      error: { code: string; message: string }
    }
    expect(payload.status).toBe('error')
    expect(payload.error.code).toBe('SKILL_NOT_FOUND')
    expect(payload.error.message).toBe(
      'Alexa skill "amzn1.ask.skill.missing" was not found on your Amazon developer account (profile "default"). Run "aata skill list" to see available skills or "aata skill deploy" to create it.',
    )
  })

  it.each([
    'ASK_AUTH_REQUIRED',
    'ASK_NOT_INSTALLED',
    'AMAZON_TOS_REQUIRED',
  ] as const)(
    'does not map %s to SKILL_NOT_FOUND when the message mentions 404',
    async (code) => {
      const dir = testDir()
      const configPath = writeCliConfig(dir, {
        applicationId: 'amzn1.ask.skill.fake',
        endpointUrl: 'https://voice.example.test/alexa',
      })
      const capture = captureIo()
      const exitCode = await runSkillStatus({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
        skillPublisherFactory: () =>
          fakePublisher({
            getSkillStatus: async () => {
              throw new SkillPublisherError(code, '404 Not Found')
            },
          }),
      })
      expect(exitCode).toBe(1)
      expect(parseJson(capture.out)).toMatchObject({
        status: 'error',
        error: { code },
      })
    },
  )

  it('reports manifest-only status with confirmed remote models as built', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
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
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: {
        inSync: boolean
        built: boolean
        failed: boolean
        report: {
          interactionModels: Record<
            string,
            { status: string; invocationName?: string }
          >
        }
      }
      nextSteps?: string[]
    }
    expect(payload.data.inSync).toBe(true)
    expect(payload.data.built).toBe(true)
    expect(payload.data.failed).toBe(false)
    expect(payload.data.report.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(payload.nextSteps ?? []).toEqual([])

    const human = captureIo()
    const humanCode = await runSkillStatus({
      configPath,
      io: human.io,
      interactive: false,
      skillEnv: env,
    })
    expect(humanCode).toBe(0)
    const lines = human.out.join('\n')
    expect(lines).toContain('Manifest build: SUCCEEDED')
    expect(lines).toContain('en-US: PRESENT, invocation "my agent"')
    expect(lines).toContain('Drift: none (local and remote are in sync)')
    expect(lines).not.toContain('still in progress or missing')
    expect(lines).not.toContain('still building')
  })

  it('warns but exits 0 while builds are still in progress', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 5,
        modelPendingPolls: 5,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: {
        inSync: boolean
        built: boolean
        failed: boolean
        report: { status: { manifest: { status: string } } }
      }
      nextSteps: string[]
    }
    expect(payload.data.inSync).toBe(true)
    expect(payload.data.failed).toBe(false)
    expect(payload.data.built).toBe(false)
    expect(payload.data.report.status.manifest.status).toBe('IN_PROGRESS')
    expect(payload.nextSteps.join('\n')).toContain('still building')
    expect(payload.nextSteps.join('\n')).not.toContain('skill deploy')

    const human = captureIo()
    const humanCode = await runSkillStatus({
      configPath,
      io: human.io,
      interactive: false,
      skillEnv: env,
    })
    expect(humanCode).toBe(0)
    expect(human.out.join('\n')).toContain(
      'Warning: one or more builds are still in progress or missing.',
    )
  })

  it('warns with drift for a missing interaction model', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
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
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: {
        inSync: boolean
        built: boolean
        failed: boolean
        report: {
          interactionModels: Record<string, { status: string }>
          drift: Array<{ kind: string }>
        }
      }
      nextSteps: string[]
    }
    expect(payload.data.inSync).toBe(false)
    expect(payload.data.built).toBe(false)
    expect(payload.data.failed).toBe(false)
    expect(payload.data.report.interactionModels['en-US']?.status).toBe(
      'UNKNOWN',
    )
    expect(payload.data.report.drift.map((item) => item.kind)).toContain(
      'interactionModel',
    )
    expect(payload.nextSteps.join('\n')).toContain(
      `Run "aata --config ${configPath} skill deploy"`,
    )
    expect(payload.nextSteps.join('\n')).not.toContain('still building')

    const human = captureIo()
    const humanCode = await runSkillStatus({
      configPath,
      io: human.io,
      interactive: false,
      skillEnv: env,
    })
    expect(humanCode).toBe(0)
    const lines = human.out.join('\n')
    expect(lines).toContain('en-US: UNKNOWN')
    expect(lines).toContain(
      'Warning: one or more builds are still in progress or missing.',
    )
    expect(lines).toContain('Warning: remote drift detected.')
    expect(lines).toContain('Interaction model for en-US is missing remotely')
    expect(lines).toContain('Run "aata skill deploy"')
  })

  it('keeps empty errors arrays for every locale in status JSON', async () => {
    const dir = testDir()
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      enabledLocales: ['en-US', 'es-ES'],
      invocationNames: { 'en-US': 'my agent', 'es-ES': 'mi agente' },
      publishing: publishingFor(),
    })
    const publisher = fakePublisher({
      getSkillStatus: async () => ({
        manifest: { status: 'SUCCEEDED', errors: [] },
        interactionModels: {
          'en-US': { status: 'SUCCEEDED', errors: [] },
          'es-ES': { status: 'SUCCEEDED', errors: [] },
        },
      }),
      getManifestSummary: async () => ({
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        locales: ['en-US', 'es-ES'],
      }),
      getInteractionModelInvocationName: async (_skillId, locale) =>
        locale === 'en-US' ? 'my agent' : 'mi agente',
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const text = capture.out.join('\n')
    expect(text).not.toContain('<circular>')
    const payload = JSON.parse(text) as {
      data: {
        report: {
          interactionModels: Record<string, { errors: unknown }>
          status: {
            interactionModels: Record<string, { errors: unknown }>
          }
        }
      }
    }
    for (const locale of ['en-US', 'es-ES']) {
      expect(payload.data.report.interactionModels[locale]?.errors).toEqual([])
      expect(
        payload.data.report.status.interactionModels[locale]?.errors,
      ).toEqual([])
    }
  })

  it('reports built when only an extra non-enabled locale is in progress', async () => {
    const dir = testDir()
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      enabledLocales: ['en-US'],
      invocationNames: { 'en-US': 'my agent' },
      publishing: publishingFor(),
    })
    const publisher = fakePublisher({
      getSkillStatus: async () => ({
        manifest: { status: 'SUCCEEDED', errors: [] },
        interactionModels: {
          'es-ES': { status: 'IN_PROGRESS', errors: [] },
        },
      }),
      getManifestSummary: async () => ({
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        locales: ['en-US', 'es-ES'],
      }),
      getInteractionModelInvocationName: async (_skillId, locale) =>
        locale === 'en-US' ? 'my agent' : undefined,
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: {
        inSync: boolean
        built: boolean
        failed: boolean
        report: {
          interactionModels: Record<string, { status: string }>
          drift: Array<{ kind: string }>
        }
      }
      nextSteps?: string[]
    }
    expect(payload.data.inSync).toBe(false)
    expect(payload.data.built).toBe(true)
    expect(payload.data.failed).toBe(false)
    expect(payload.data.report.interactionModels['en-US']).toMatchObject({
      status: 'PRESENT',
      invocationName: 'my agent',
    })
    expect(payload.data.report.interactionModels['es-ES']?.status).toBe(
      'IN_PROGRESS',
    )
    expect(payload.data.report.drift.map((item) => item.kind)).toContain(
      'extraLocale',
    )
    expect(payload.nextSteps?.join('\n')).toContain(
      `Run "aata --config ${configPath} skill deploy"`,
    )
    expect(payload.nextSteps?.join('\n')).not.toContain('still building')
  })

  it('reports drift as a warning and exits 0', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        manifestPendingPolls: 0,
        modelPendingPolls: 0,
        locales: ['en-US', 'es-ES'],
        invocationNames: { 'en-US': 'other agent' },
        endpointUrl: 'https://old.example.test/alexa',
        sslCertificateType: 'Trusted',
        enabled: false,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: { inSync: boolean; report: { drift: Array<{ kind: string }> } }
      nextSteps: string[]
    }
    expect(payload.data.inSync).toBe(false)
    const kinds = payload.data.report.drift.map((item) => item.kind)
    expect(kinds).toContain('endpointUrl')
    expect(kinds).toContain('sslCertificateType')
    expect(kinds).toContain('extraLocale')
    expect(kinds).toContain('invocationName')
    expect(kinds).toContain('enablement')
    expect(payload.nextSteps.join('\n')).toContain(
      `Run "aata --config ${configPath} skill deploy"`,
    )
  })

  it('exits 1 when a build failed', async () => {
    const dir = testDir()
    const env = fakeAskEnv(dir, {
      scenario: 'model-fail',
      state: {
        manifestPolls: 0,
        modelPolls: 0,
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      data: { failed: boolean; built: boolean }
      nextSteps: string[]
    }
    expect(payload.data.failed).toBe(true)
    expect(payload.data.built).toBe(false)
    expect(payload.nextSteps.join('\n')).toContain(
      'Fix the reported build errors',
    )

    const human = captureIo()
    const humanCode = await runSkillStatus({
      configPath,
      io: human.io,
      interactive: false,
      skillEnv: env,
    })
    expect(humanCode).toBe(1)
    const lines = human.out.join('\n')
    expect(lines).toContain('en-US: FAILED')
    expect(lines).toContain('Warning: one or more builds failed.')
  })

  it('formats custom --config paths in nextSteps with double outer quotes', async () => {
    const dir = testDir()
    const spacedDir = join(dir, 'my config')
    mkdirSync(spacedDir)
    const configPath = writeCliConfig(spacedDir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const publisher = fakePublisher({
      getSkillStatus: async () => ({
        manifest: { status: 'IN_PROGRESS', errors: [] },
        interactionModels: { 'en-US': { status: 'IN_PROGRESS', errors: [] } },
      }),
      getManifestSummary: async () => ({
        endpointUrl: 'https://old.example.test/alexa',
        sslCertificateType: 'Wildcard',
        locales: ['en-US'],
      }),
      getInteractionModelInvocationName: async () => 'my agent',
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const next = payload.nextSteps.join('\n')
    expect(next).toContain(`"aata --config '${configPath}' skill status"`)
    expect(next).toContain(`"aata --config '${configPath}' skill deploy"`)
    expect(next).not.toContain("'aata --config")
  })

  it('emits clean drift messages and --config-aware next steps for skill status --json', async () => {
    const dir = testDir()
    const customDir = join(dir, 'custom')
    mkdirSync(customDir)
    const configPath = writeCliConfig(customDir, {
      applicationId: 'amzn1.ask.skill.fake',
      endpointUrl: 'https://voice.example.test/alexa',
      publishing: publishingFor(),
    })
    const publisher = fakePublisher({
      getInteractionModelInvocationName: async () => undefined,
    })
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath,
      json: true,
      io: capture.io,
      interactive: false,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
      configPath: string
      data: {
        inSync: boolean
        report: {
          drift: Array<{ kind: string; locale?: string; message: string }>
        }
      }
      nextSteps: string[]
    }
    expect(payload.status).toBe('ready')
    expect(payload.changed).toBe(false)
    expect(payload.actions).toEqual([])
    expect(payload.configPath).toBe(configPath)
    expect(payload.data.inSync).toBe(false)
    const drift = payload.data.report.drift.find(
      (item) => item.kind === 'interactionModel' && item.locale === 'en-US',
    )
    expect(drift?.message).toBe(
      'Interaction model for en-US is missing remotely.',
    )
    expect(drift?.message).not.toContain('aata skill deploy')
    expect(payload.nextSteps[0]).toBe(
      `Run "aata --config ${configPath} skill deploy" to sync the remote skill with local settings.`,
    )
    expect(payload.nextSteps.join('\n')).not.toContain(
      'run "aata skill deploy"',
    )
  })

  it('requires an applicationId', async () => {
    const dir = testDir()
    const draft = minimalDraft({ dir })
    writeSetupJson(dir, draft)
    const capture = captureIo()
    const code = await runSkillStatus({
      configPath: join(dir, 'config.json'),
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'SKILL_APPLICATION_ID_REQUIRED' },
    })
  })
})

describe('endpoint validation', () => {
  const noTunnel = async () => ({
    kind: 'none' as const,
    suggestedSslCertificateType: 'Wildcard' as const,
    cloudflareFallbackCommand: 'cloudflared tunnel --url http://127.0.0.1:3456',
    tailscaleFallbackCommand: 'tailscale funnel 3456',
    tailscaleInstalled: false,
  })

  it('rejects the placeholder in the interactive validator and accepts a valid endpoint', async () => {
    let placeholderError: string | Error | undefined
    let validError: string | Error | undefined
    const prompt = scriptedPrompt({
      text: (options) => {
        placeholderError = options.validate?.(
          SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
        )
        validError = options.validate?.('https://voice.example.test/alexa')
        return 'https://voice.example.test/alexa'
      },
    })
    const result = await ensureEndpointUrl({
      publicPort: 3456,
      prompt,
      interactive: true,
      yes: false,
      detectTunnel: noTunnel,
    })
    expect(placeholderError).toBe(PLACEHOLDER_ENDPOINT_MESSAGE)
    expect(validError).toBeUndefined()
    expect(result).toMatchObject({
      ok: true,
      endpointUrl: 'https://voice.example.test/alexa',
    })
  })

  it('returns ENDPOINT_INVALID for loopback endpoints entered interactively', async () => {
    for (const endpoint of [
      'https://localhost/alexa',
      'https://127.0.0.2/alexa',
      'https://[::1]/alexa',
    ]) {
      let validationError: string | Error | undefined
      const prompt = scriptedPrompt({
        text: (options) => {
          validationError = options.validate?.(endpoint)
          return endpoint
        },
      })
      const result = await ensureEndpointUrl({
        publicPort: 3456,
        prompt,
        interactive: true,
        yes: false,
        detectTunnel: noTunnel,
      })
      expect(validationError, endpoint).toBe(
        'endpointUrl must be a publicly reachable HTTPS host, not a loopback address',
      )
      expect(result, endpoint).toEqual({
        ok: false,
        code: 'ENDPOINT_INVALID',
        message:
          'endpointUrl must be a publicly reachable HTTPS host, not a loopback address',
      })
    }
  })

  it('rejects a placeholder returned by the prompt adapter', async () => {
    const prompt = scriptedPrompt({
      text: () => SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
    })
    const result = await ensureEndpointUrl({
      publicPort: 3456,
      prompt,
      interactive: true,
      yes: false,
      detectTunnel: noTunnel,
    })
    expect(result).toEqual({
      ok: false,
      code: 'ENDPOINT_REQUIRED',
      message: PLACEHOLDER_ENDPOINT_MESSAGE,
    })
  })

  it('accepts a valid non-interactive endpoint', async () => {
    const result = await ensureEndpointUrl({
      endpointUrl: 'https://voice.example.test/alexa',
      publicPort: 3456,
      prompt: null,
      interactive: false,
      yes: true,
    })
    expect(result).toMatchObject({
      ok: true,
      endpointUrl: 'https://voice.example.test/alexa',
    })
  })

  it('passes a visible placeholder and accepts the default on empty Enter', async () => {
    const suggested = 'https://my-mac.tail1234.ts.net/alexa'
    const prompt = scriptedPrompt({
      text: (options) => {
        expect(options.placeholder).toBe(suggested)
        expect(options.defaultValue).toBe(suggested)
        expect(options.validate?.('')).toBeUndefined()
        return options.defaultValue ?? ''
      },
    })
    const result = await ensureEndpointUrl({
      publicPort: 3456,
      prompt,
      interactive: true,
      yes: false,
      detectTunnel: async () => ({
        kind: 'tailscale',
        suggestedEndpointUrl: suggested,
        suggestedSslCertificateType: 'Trusted',
        funnelActive: false,
        startCommand: 'tailscale funnel 3456',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
      }),
    })
    expect(result).toMatchObject({ ok: true, endpointUrl: suggested })

    let placeholder: string | undefined
    const fallbackPrompt = scriptedPrompt({
      text: (options) => {
        placeholder = options.placeholder
        return 'https://voice.example.test/alexa'
      },
    })
    const fallback = await ensureEndpointUrl({
      publicPort: 3456,
      prompt: fallbackPrompt,
      interactive: true,
      yes: false,
      detectTunnel: noTunnel,
    })
    expect(fallback).toMatchObject({
      ok: true,
      endpointUrl: 'https://voice.example.test/alexa',
    })
    expect(placeholder).toBe('https://your-host.example/alexa')
  })
})
