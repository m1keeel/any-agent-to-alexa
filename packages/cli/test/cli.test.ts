import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  BridgeConfigSchema,
  ConfigError,
  parseConfig,
  verifyPin,
} from '@any-agent-alexa/core'
import {
  SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
  SkillPublisherError,
  type AlexaSkillPublisher,
} from '@any-agent-alexa/alexa-skill'
import {
  runAgentsAdd,
  runAgentsDefault,
  runAgentsList,
  runAgentsRemove,
} from '../src/commands/agents.js'
import { runConfigPath, runConfigShow } from '../src/commands/config.js'
import {
  runLocalesDefault,
  runLocalesDisable,
  runLocalesEnable,
  runLocalesList,
} from '../src/commands/locales.js'
import {
  runSecurityMode,
  runSecurityPin,
  runSecurityShow,
} from '../src/commands/security.js'
import {
  runInvocationReset,
  runInvocationSet,
  runInvocationShow,
} from '../src/commands/invocation.js'
import {
  runWorkspacesAdd,
  runWorkspacesDefault,
  runWorkspacesList,
  runWorkspacesRemove,
} from '../src/commands/workspaces.js'
import { runSetup } from '../src/commands/setup.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import { diagnose } from '../src/commands/doctor.js'
import { runPairingFlow } from '../src/setup/pairing.js'
import { runStart } from '../src/commands/start.js'
import {
  buildTransactionPlan,
  applyTransaction,
} from '../src/config/transaction.js'
import {
  loadSetupState,
  makeSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import { redactSecrets } from '../src/config/redact.js'
import { ConfigStore } from '../src/config/store.js'
import { writeJsonResult } from '../src/ui/output.js'
import {
  createClackPromptAdapter,
  type ClackPromptModule,
  type TextPromptOptions,
} from '../src/ui/clack.js'
import { agentTemplateFor, needsOpenCodeHttp } from '../src/catalog/agents.js'
import {
  promptAgentConfiguration,
  runSetupPromptJourney,
} from '../src/setup/prompts.js'
import { PLACEHOLDER_ENDPOINT_MESSAGE } from '../src/setup/skill.js'
import {
  captureIo,
  freePort,
  readConfig,
  scriptedPrompt,
  tempDir,
  writeCliConfig,
} from './helpers.js'
import { projectPackage, rawSettings } from '../src/setup/planner.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function writeMinimalConfig(
  dir: string,
  options: { workspaces?: Record<string, unknown> } = {},
): string {
  const config = {
    version: 1,
    server: { host: '127.0.0.1', port: 3456 },
    localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
    alexa: {
      applicationId: 'amzn1.ask.skill.test',
      allowedUserIds: ['amzn1.ask.account.test'],
      defaultLocale: 'en-US',
    },
    storage: { dbPath: join(dir, 'bridge.db') },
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
    ...(options.workspaces !== undefined
      ? { workspaces: options.workspaces }
      : {}),
  }
  const path = join(dir, 'config.json')
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
  return path
}

function expectConfigCode(fn: () => void, code: string): void {
  try {
    fn()
    throw new Error(`Expected ConfigError ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).code).toBe(code)
  }
}

const askFixture = fileURLToPath(
  new URL('../../../tests/fixtures/fake-ask.mjs', import.meta.url),
)

const ASK_ENV_KEYS = [
  'AATA_FAKE_ASK_STATE',
  'AATA_FAKE_ASK_LOG',
  'AATA_FAKE_ASK_SCENARIO',
] as const

function fakeAskEnv(
  dir: string,
  options: { scenario?: string; state?: Record<string, unknown> } = {},
): NodeJS.ProcessEnv {
  const statePath = join(dir, 'fake-ask-state.json')
  writeFileSync(statePath, `${JSON.stringify(options.state ?? {}, null, 2)}\n`)
  return {
    ...process.env,
    AATA_FAKE_ASK_STATE: statePath,
    AATA_FAKE_ASK_LOG: join(dir, 'fake-ask-log.jsonl'),
    ...(options.scenario !== undefined
      ? { AATA_FAKE_ASK_SCENARIO: options.scenario }
      : {}),
  }
}

function withAskEnv<T>(
  env: NodeJS.ProcessEnv,
  fn: () => Promise<T>,
): Promise<T> {
  const before = ASK_ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of ASK_ENV_KEYS) {
    const value = env[key]
    if (value !== undefined) {
      process.env[key] = value
    }
  }
  return fn().finally(() => {
    for (const [key, value] of before) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })
}

function fakeSkillPublisher(
  overrides: Partial<AlexaSkillPublisher> = {},
): AlexaSkillPublisher & { calls: string[] } {
  const calls: string[] = []
  return {
    kind: 'fake',
    healthcheck: async () => ({ ok: true, version: '2.30.0' }),
    listVendors: async () => [
      { id: 'VENDOR_1', name: 'Fake Vendor', roles: [] },
    ],
    listSkills: async () => [],
    createSkill: async () => {
      calls.push('create')
      return { skillId: 'amzn1.ask.skill.deployed' }
    },
    updateManifest: async () => {
      calls.push('update')
    },
    updateInteractionModel: async (_skillId, locale) => {
      calls.push(`model:${locale}`)
    },
    getSkillStatus: async () => ({
      manifest: { status: 'SUCCEEDED', errors: [] },
      interactionModels: { 'en-US': { status: 'SUCCEEDED', errors: [] } },
    }),
    enableForTesting: async () => {
      calls.push('enable')
    },
    getEnablementStatus: async () => true,
    getManifestSummary: async () => ({
      endpointUrl: 'https://voice.example.test/alexa',
      sslCertificateType: 'Wildcard',
      locales: ['en-US'],
    }),
    getInteractionModelInvocationName: async () => 'my agent',
    ...overrides,
    calls,
  }
}

const noTunnel = async () => ({
  kind: 'none' as const,
  suggestedSslCertificateType: 'Wildcard' as const,
  cloudflareFallbackCommand: 'cloudflared tunnel --url http://127.0.0.1:3456',
  tailscaleFallbackCommand: 'tailscale funnel 3456',
  tailscaleInstalled: false,
})

function setupJourneyPrompt(
  deployAnswer: boolean | null,
  settings: {
    planAnswer?: boolean
    onConfirm?: (message: string) => void
    onEndpointPrompt?: (options: TextPromptOptions) => void
    endpointAnswer?: () => string | null
  } = {},
) {
  return scriptedPrompt({
    text: (options) => {
      if (options.message === 'CLI executable') {
        return process.execPath
      }
      if (options.message.startsWith('Argument template')) {
        return JSON.stringify([
          '-e',
          'console.log(process.argv[1])',
          '{{prompt}}',
        ])
      }
      if (options.message === 'Invocation name for en-US') {
        return 'my agent'
      }
      if (options.message.startsWith('Public HTTPS endpoint')) {
        settings.onEndpointPrompt?.(options)
        if (settings.endpointAnswer !== undefined) {
          return settings.endpointAnswer()
        }
        return options.defaultValue ?? 'https://voice.example.test/alexa'
      }
      return options.defaultValue ?? null
    },
    confirm: (confirmOptions) => {
      settings.onConfirm?.(confirmOptions.message)
      if (
        confirmOptions.message.startsWith(
          'Deploy and enable your Alexa skill automatically',
        )
      ) {
        return deployAnswer
      }
      if (
        confirmOptions.message ===
        'Do you already know your Alexa Skill ID and user ID?'
      ) {
        return false
      }
      if (confirmOptions.message.startsWith('Apply these changes')) {
        return settings.planAnswer ?? true
      }
      if (confirmOptions.message === 'Add a workspace?') {
        return false
      }
      return confirmOptions.initialValue ?? false
    },
    select: <T extends string>(options: {
      message: string
      options: ReadonlyArray<{ value: T }>
      initialValue?: T
    }) => {
      if (options.message === 'Default Alexa locale') {
        return 'en-US' as T
      }
      if (options.message === 'Output mode') {
        return 'text' as T
      }
      if (options.message === 'Default agent') {
        return 'generic-cli' as T
      }
      if (options.message === 'Default security mode') {
        return 'read-only' as T
      }
      return options.initialValue ?? options.options[0]?.value ?? null
    },
    multiselect: <T extends string>(options: {
      message: string
      options: ReadonlyArray<{ value: T }>
    }) => {
      if (options.message === 'Alexa locales to enable') {
        return ['en-US'] as T[]
      }
      if (options.message === 'Agent drivers to enable') {
        return ['generic-cli'] as T[]
      }
      return options.options.map((option) => option.value)
    },
  })
}

describe('config inspection', () => {
  it('prints the resolved config path and redacts secrets', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      driver: 'http-agent',
      driverConfig: {
        baseUrl: 'https://agent.example.test',
        bearerToken: 'super-secret-token',
        bearerTokenEnv: 'AGENT_TOKEN',
        headers: { Authorization: 'Bearer abc' },
        apiKeyEnv: 'AGENT_KEY',
      },
    })

    const pathCapture = captureIo()
    expect(
      await runConfigPath({
        configPath,
        json: true,
        io: pathCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(pathCapture.out)).toMatchObject({
      status: 'ready',
      configPath,
      data: { path: configPath },
    })

    const showCapture = captureIo()
    expect(
      await runConfigShow({
        configPath,
        json: true,
        io: showCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(showCapture.out) as {
      data: {
        agents: Record<string, { driverConfig: Record<string, unknown> }>
      }
    }
    const driverConfig = envelope.data.agents['claude']!.driverConfig
    expect(driverConfig['baseUrl']).toBe('https://agent.example.test')
    expect(driverConfig['bearerToken']).toBe('<redacted>')
    expect(driverConfig['headers']).toBe('<redacted>')
    expect(driverConfig['bearerTokenEnv']).toBe('AGENT_TOKEN')
    expect(driverConfig['apiKeyEnv']).toBe('AGENT_KEY')
  })

  it('redacts recursively, including nested arrays and headers', () => {
    const redacted = redactSecrets({
      security: { pinHash: 'a', pinSalt: 'b' },
      driverConfig: {
        auth: { bearerToken: 'token', password: 'pw', username: 'user' },
        headers: { Authorization: 'x', 'X-Other': 'y' },
        entries: [{ accessToken: 'x', label: 'ok' }],
      },
      apiKeyEnv: 'KEY',
    }) as Record<string, unknown>
    const driverConfig = redacted['driverConfig'] as Record<string, unknown>
    expect(redacted['security']).toEqual({
      pinHash: '<redacted>',
      pinSalt: '<redacted>',
    })
    expect(driverConfig['headers']).toBe('<redacted>')
    expect(driverConfig['auth']).toMatchObject({
      bearerToken: '<redacted>',
      password: '<redacted>',
      username: 'user',
    })
    expect(driverConfig['entries']).toEqual([
      { accessToken: '<redacted>', label: 'ok' },
    ])
    expect(redacted['apiKeyEnv']).toBe('KEY')
  })

  it('preserves shared non-circular arrays and objects at every occurrence', () => {
    const sharedArray = ['value', { label: 'item' }]
    const sharedObject = { nested: 'value', list: ['a', 'b'] }
    const redacted = redactSecrets({
      firstArray: sharedArray,
      secondArray: sharedArray,
      nested: { thirdArray: sharedArray },
      firstObject: sharedObject,
      secondObject: sharedObject,
      repeated: [sharedArray, sharedArray],
    }) as Record<string, unknown>
    expect(redacted['firstArray']).toEqual(['value', { label: 'item' }])
    expect(redacted['secondArray']).toEqual(redacted['firstArray'])
    expect(
      (redacted['nested'] as Record<string, unknown>)['thirdArray'],
    ).toEqual(redacted['firstArray'])
    expect(redacted['firstObject']).toEqual({
      nested: 'value',
      list: ['a', 'b'],
    })
    expect(redacted['secondObject']).toEqual(redacted['firstObject'])
    expect(redacted['repeated']).toEqual([
      redacted['firstArray'],
      redacted['firstArray'],
    ])
  })

  it('replaces true circular objects and arrays with <circular>', () => {
    const circularObject: Record<string, unknown> = { name: 'root' }
    circularObject['self'] = circularObject
    circularObject['list'] = [circularObject]
    const circularArray: unknown[] = ['value']
    circularArray.push(circularArray)
    const redacted = redactSecrets({
      object: circularObject,
      array: circularArray,
    }) as Record<string, unknown>
    expect(redacted['object']).toEqual({
      name: 'root',
      self: '<circular>',
      list: ['<circular>'],
    })
    expect(redacted['array']).toEqual(['value', '<circular>'])
  })

  it('redacts the JSON envelope centrally', () => {
    const capture = captureIo()
    writeJsonResult(capture.io, {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: '/tmp/config.json',
      data: {
        driverConfig: { bearerToken: 'secret-token', apiKeyEnv: 'AGENT_KEY' },
        headers: { Authorization: 'Bearer secret' },
        security: { pinHash: 'hash', pinSalt: 'salt' },
      },
    })
    const text = capture.out.join('\n')
    expect(text).not.toContain('secret-token')
    expect(text).not.toContain('Bearer secret')
    expect(text).not.toContain('"hash"')
    expect(text).toContain('<redacted>')
    expect(text).toContain('AGENT_KEY')
  })

  it('fails cleanly for a missing config', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runConfigShow({
      configPath: join(dir, 'missing.json'),
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'error',
      error: { code: 'CONFIG_OR_SETUP_REQUIRED' },
    })
  })
})

describe('agent management', () => {
  it('lists configured agents without secrets', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      driver: 'http-agent',
      driverConfig: {
        baseUrl: 'https://agent.example.test',
        bearerToken: 'secret',
      },
    })
    const capture = captureIo()
    expect(
      await runAgentsList({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(capture.out) as {
      data: Array<Record<string, unknown>>
    }
    expect(envelope.data[0]).toMatchObject({
      id: 'claude',
      driver: 'http-agent',
      displayName: 'Claude',
      enabled: true,
      default: true,
      securityMode: 'read-only',
    })
    expect(JSON.stringify(envelope)).not.toContain('secret')
  })

  it('warns when normalizing an explicit --id', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runAgentsAdd({
      configPath,
      driver: 'generic-cli',
      id: 'Bad Agent!',
      command: process.execPath,
      argsTemplate: JSON.stringify([
        '-e',
        'console.log(process.argv[1])',
        '{{prompt}}',
      ]),
      yes: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    expect(capture.err.join('\n')).toContain(
      'Normalized ID "Bad Agent!" to "bad-agent".',
    )
    const config = readConfig(configPath) as {
      agents: Record<string, unknown>
    }
    expect(config.agents['bad-agent']).toBeDefined()
  })

  it('renders aligned human agent tables without tabs', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runAgentsList({
        configPath,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const text = capture.out.join('\n')
    expect(text).not.toContain('\t')
    expect(capture.out[0]).toMatch(
      /^ID\s+DRIVER\s+DISPLAY NAME\s+ALIASES\s+ENABLED\s+DEFAULT\s+SECURITY$/,
    )
  })

  it('adds, defaults and refuses to remove referenced agents', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const addCapture = captureIo()
    expect(
      await runAgentsAdd({
        configPath,
        driver: 'generic-cli',
        id: 'helper',
        command: process.execPath,
        argsTemplate: JSON.stringify([
          '-e',
          'console.log(process.argv[1])',
          '{{prompt}}',
        ]),
        alias: ['helper', 'mi helper'],
        yes: true,
        json: true,
        io: addCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const addEnvelope = parseJson(addCapture.out) as {
      status: string
      changed: boolean
    }
    expect(addEnvelope).toMatchObject({ status: 'updated', changed: true })
    const config = readConfig(configPath) as {
      agents: Record<string, { aliases: string[] }>
    }
    expect(config.agents['helper']?.aliases).toEqual(['helper', 'mi helper'])

    const defaultCapture = captureIo()
    expect(
      await runAgentsDefault('helper', {
        configPath,
        yes: true,
        json: true,
        io: defaultCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (readConfig(configPath) as { defaults: { agentId: string } }).defaults
        .agentId,
    ).toBe('helper')

    const removeCapture = captureIo()
    expect(
      await runAgentsRemove('helper', {
        configPath,
        yes: true,
        json: true,
        io: removeCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(removeCapture.out)).toMatchObject({
      status: 'error',
      error: { code: 'AGENT_IS_DEFAULT' },
    })
    expect(
      (readConfig(configPath) as { agents: Record<string, unknown> }).agents[
        'helper'
      ],
    ).toBeDefined()
  })

  it('refuses to disable the last enabled agent', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runAgentsAdd({
      configPath,
      driver: 'generic-cli',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const configureCapture = captureIo()
    const { runAgentsConfigure } = await import('../src/commands/agents.js')
    const configureCode = await runAgentsConfigure('claude', {
      configPath,
      enabled: false,
      yes: true,
      json: true,
      io: configureCapture.io,
      interactive: false,
    })
    expect(configureCode).toBe(0)
    const disableLastCapture = captureIo()
    const disableLastCode = await runAgentsConfigure('generic-cli', {
      configPath,
      enabled: false,
      yes: true,
      json: true,
      io: disableLastCapture.io,
      interactive: false,
    })
    expect(disableLastCode).toBe(1)
    expect(parseJson(disableLastCapture.out)).toMatchObject({
      status: 'error',
      error: { code: 'LAST_ENABLED_AGENT' },
    })
    expect(
      (
        readConfig(configPath) as {
          agents: Record<string, { enabled: boolean }>
        }
      ).agents['generic-cli']?.enabled,
    ).toBe(true)

    const removeCapture = captureIo()
    expect(
      await runAgentsRemove('generic-cli', {
        configPath,
        yes: true,
        json: true,
        io: removeCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(removeCapture.out)).toMatchObject({
      status: 'error',
      error: { code: 'LAST_ENABLED_AGENT' },
    })
  })

  it('does not persist schema-defaulted baseUrl for OpenCode 2.x or ACP agents', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const addCapture = captureIo()
    const addPrompt = scriptedPrompt({
      text: (options) => {
        if (options.message === 'Agent id') {
          return 'opencode'
        }
        if (options.message === 'Display name') {
          return 'OpenCode'
        }
        if (options.message === 'Aliases (comma-separated)') {
          return 'opencode, open code'
        }
        if (options.message === 'OpenCode executable') {
          return process.execPath
        }
        return options.defaultValue ?? ''
      },
      password: () => '',
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
      confirm: (options) => options.initialValue ?? false,
    })
    const addCode = await runAgentsAdd({
      configPath,
      driver: 'opencode',
      opencodeVersion: '2',
      interactive: true,
      prompt: addPrompt,
      yes: true,
      json: true,
      io: addCapture.io,
    })
    expect(addCode).toBe(0)
    const added = readConfig(configPath) as {
      agents: Record<string, { driverConfig: Record<string, unknown> }>
    }
    expect(added.agents['opencode']?.driverConfig['version']).toBe('2')
    expect(added.agents['opencode']?.driverConfig).not.toHaveProperty('baseUrl')
    expect(added.agents['opencode']?.driverConfig).not.toHaveProperty('auth')

    const raw = readConfig(configPath) as {
      agents: Record<string, unknown>
    }
    raw.agents['opencode'] = {
      driver: 'opencode',
      displayName: 'OpenCode',
      aliases: ['open code', 'opencode'],
      enabled: true,
      driverConfig: {
        opencodeBinary: process.execPath,
        version: 'auto',
        transport: 'acp',
      },
    }
    writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`)
    const { runAgentsConfigure } = await import('../src/commands/agents.js')
    const configureCapture = captureIo()
    const configurePrompt = scriptedPrompt({
      text: (options) => options.defaultValue ?? '',
      password: () => '',
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
      confirm: (options) => options.initialValue ?? true,
    })
    const configureCode = await runAgentsConfigure('opencode', {
      configPath,
      interactive: true,
      prompt: configurePrompt,
      yes: true,
      json: true,
      io: configureCapture.io,
    })
    expect(configureCode).toBe(0)
    const configured = readConfig(configPath) as {
      agents: Record<string, { driverConfig: Record<string, unknown> }>
    }
    expect(configured.agents['opencode']?.driverConfig['transport']).toBe('acp')
    expect(configured.agents['opencode']?.driverConfig).not.toHaveProperty(
      'baseUrl',
    )

    const baseUrlDir = tempDir()
    const baseUrlConfig = writeCliConfig(baseUrlDir)
    const baseUrlCapture = captureIo()
    expect(
      await runAgentsAdd({
        configPath: baseUrlConfig,
        driver: 'opencode',
        opencodeVersion: '1',
        baseUrl: 'http://127.0.0.1:5000',
        yes: true,
        json: true,
        io: baseUrlCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const withBaseUrl = readConfig(baseUrlConfig) as {
      agents: Record<string, { driverConfig: Record<string, unknown> }>
    }
    expect(withBaseUrl.agents['opencode']?.driverConfig['baseUrl']).toBe(
      'http://127.0.0.1:5000',
    )
  })
})

describe('workspace management', () => {
  it('adds a workspace, sets it as default and refuses to remove the default', async () => {
    const dir = tempDir()
    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runWorkspacesAdd('repo', {
        configPath,
        path: workspacePath,
        displayName: 'Repo',
        alias: ['backend'],
        defaultAgent: 'claude',
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      defaults: { workspaceId: string }
      workspaces: Record<string, { path: string; aliases: string[] }>
    }
    expect(config.defaults.workspaceId).toBe('repo')
    expect(config.workspaces['repo']?.path).toBe(workspacePath)
    expect(config.workspaces['repo']?.aliases).toEqual(['backend'])

    const listCapture = captureIo()
    expect(
      await runWorkspacesList({
        configPath,
        json: true,
        io: listCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(listCapture.out)).toMatchObject({
      data: [{ id: 'repo', default: true }],
    })

    const removeCapture = captureIo()
    expect(
      await runWorkspacesRemove('repo', {
        configPath,
        yes: true,
        json: true,
        io: removeCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(removeCapture.out)).toMatchObject({
      error: { code: 'WORKSPACE_IS_DEFAULT' },
    })
  })

  it('warns when normalizing an explicit workspace id', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const capture = captureIo()
    expect(
      await runWorkspacesAdd('Bad Workspace!', {
        configPath,
        path: workspacePath,
        yes: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(capture.err.join('\n')).toContain(
      'Normalized ID "Bad Workspace!" to "bad-workspace".',
    )
    const config = readConfig(configPath) as {
      workspaces: Record<string, unknown>
    }
    expect(config.workspaces['bad-workspace']).toBeDefined()
  })

  it('renders aligned human workspace tables without tabs', async () => {
    const dir = tempDir()
    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const configPath = writeCliConfig(dir)
    const addCapture = captureIo()
    expect(
      await runWorkspacesAdd('repo', {
        configPath,
        path: workspacePath,
        yes: true,
        json: true,
        io: addCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const capture = captureIo()
    expect(
      await runWorkspacesList({
        configPath,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(capture.out.join('\n')).not.toContain('\t')
    expect(capture.out[0]).toMatch(
      /^ID\s+PATH\s+DISPLAY NAME\s+ALIASES\s+DEFAULT AGENT\s+DEFAULT$/,
    )
  })

  it('creates a missing workspace directory only when approved', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const missing = join(dir, 'new-repo')

    const refused = captureIo()
    expect(
      await runWorkspacesAdd('new-repo', {
        configPath,
        path: missing,
        yes: true,
        json: true,
        io: refused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(existsSync(missing)).toBe(false)
    expect(parseJson(refused.out)).toMatchObject({
      error: { code: 'WORKSPACE_PATH_MISSING' },
    })

    const created = captureIo()
    expect(
      await runWorkspacesAdd('new-repo', {
        configPath,
        path: missing,
        createDirectory: true,
        yes: true,
        json: true,
        io: created.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(existsSync(missing)).toBe(true)
    expect(statSync(missing).isDirectory()).toBe(true)
  })

  it('persists mutations when defaults and workspaces are omitted', async () => {
    const dir = tempDir()
    const configPath = writeMinimalConfig(dir)
    const agentCapture = captureIo()
    expect(
      await runAgentsDefault('claude', {
        configPath,
        yes: true,
        json: true,
        io: agentCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (readConfig(configPath) as { defaults: { agentId: string } }).defaults
        .agentId,
    ).toBe('claude')

    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const addDir = tempDir()
    const addConfig = writeMinimalConfig(addDir)
    const addCapture = captureIo()
    expect(
      await runWorkspacesAdd('repo', {
        configPath: addConfig,
        path: workspacePath,
        yes: true,
        json: true,
        io: addCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const added = readConfig(addConfig) as {
      defaults: { workspaceId: string }
      workspaces: Record<string, { path: string }>
    }
    expect(added.workspaces['repo']?.path).toBe(workspacePath)
    expect(added.defaults.workspaceId).toBe('repo')

    const secondDir = tempDir()
    const secondPath = join(secondDir, 'repo')
    mkdirSync(secondPath)
    const secondConfig = writeMinimalConfig(secondDir, {
      workspaces: {
        repo: {
          path: secondPath,
          displayName: 'Repo',
          aliases: ['repo'],
          securityModeOverrides: {},
        },
      },
    })
    const defaultCapture = captureIo()
    expect(
      await runWorkspacesDefault('repo', {
        configPath: secondConfig,
        yes: true,
        json: true,
        io: defaultCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (readConfig(secondConfig) as { defaults: { workspaceId: string } })
        .defaults.workspaceId,
    ).toBe('repo')
  })

  it('changes the default workspace', async () => {
    const dir = tempDir()
    const first = join(dir, 'first')
    const second = join(dir, 'second')
    mkdirSync(first)
    mkdirSync(second)
    const configPath = writeCliConfig(dir)
    for (const [id, path] of [
      ['first', first],
      ['second', second],
    ] as const) {
      const capture = captureIo()
      expect(
        await runWorkspacesAdd(id, {
          configPath,
          path,
          yes: true,
          json: true,
          io: capture.io,
          interactive: false,
        }),
      ).toBe(0)
    }
    const capture = captureIo()
    expect(
      await runWorkspacesDefault('second', {
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (readConfig(configPath) as { defaults: { workspaceId: string } }).defaults
        .workspaceId,
    ).toBe('second')
  })
})

describe('locale and invocation management', () => {
  it('enables a locale and regenerates the package', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      alexa: { enabledLocales: string[]; defaultLocale: string }
    }
    expect(config.alexa.enabledLocales).toEqual(['en-US', 'es-ES'])
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'es-ES.json'),
      ),
    ).toBe(true)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const next = payload.nextSteps.join('\n')
    expect(next).toContain(
      `Run "aata --config ${configPath} skill deploy" to sync Amazon automatically via ask-cli.`,
    )
    expect(next).toContain(
      `Restart "aata --config ${configPath} start" for the changes to take effect.`,
    )
  })

  it('requires a replacement when disabling the default locale', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      enabledLocales: ['en-US', 'es-ES'],
      defaultLocale: 'en-US',
    })
    const refused = captureIo()
    expect(
      await runLocalesDisable('en-US', {
        configPath,
        json: true,
        io: refused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(refused.out)).toMatchObject({
      error: { code: 'LOCALE_DEFAULT_REQUIRED' },
    })

    const accepted = captureIo()
    expect(
      await runLocalesDisable('en-US', {
        configPath,
        defaultLocale: 'es-ES',
        json: true,
        io: accepted.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      alexa: { enabledLocales: string[]; defaultLocale: string }
    }
    expect(config.alexa.enabledLocales).toEqual(['es-ES'])
    expect(config.alexa.defaultLocale).toBe('es-ES')
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'en-US.json'),
      ),
    ).toBe(false)
  })

  it('sets a locale as default and enables it when needed', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runLocalesDefault('es-MX', {
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      alexa: { enabledLocales: string[]; defaultLocale: string }
    }
    expect(config.alexa.enabledLocales).toEqual(['en-US', 'es-MX'])
    expect(config.alexa.defaultLocale).toBe('es-MX')
  })

  it('lists locales with default status', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runLocalesList({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(capture.out) as {
      data: Array<Record<string, unknown>>
    }
    expect(
      envelope.data.find((entry) => entry['locale'] === 'en-US'),
    ).toMatchObject({
      enabled: true,
      default: true,
    })
  })

  it('sets and resets an invocation name only for enabled locales', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runInvocationSet(['my', 'coding', 'agent'], {
        configPath,
        locale: 'en-US',
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (
        readConfig(configPath) as {
          alexa: { invocationNames: Record<string, string> }
        }
      ).alexa.invocationNames['en-US'],
    ).toBe('my coding agent')
    const model = JSON.parse(
      readFileSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'en-US.json'),
        'utf8',
      ),
    ) as { interactionModel: { languageModel: { invocationName: string } } }
    expect(model.interactionModel.languageModel.invocationName).toBe(
      'my coding agent',
    )

    const showCapture = captureIo()
    expect(
      await runInvocationShow({
        configPath,
        json: true,
        io: showCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(showCapture.out)).toMatchObject({
      data: [
        {
          locale: 'en-US',
          invocationName: 'my coding agent',
          source: 'override',
        },
      ],
    })

    const disabled = captureIo()
    expect(
      await runInvocationSet(['mi', 'agente'], {
        configPath,
        locale: 'es-ES',
        json: true,
        io: disabled.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(disabled.out)).toMatchObject({
      error: { code: 'LOCALE_NOT_ENABLED' },
    })

    const reset = captureIo()
    expect(
      await runInvocationReset({
        configPath,
        locale: 'en-US',
        yes: true,
        json: true,
        io: reset.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (
        readConfig(configPath) as {
          alexa: { invocationNames: Record<string, string> }
        }
      ).alexa.invocationNames['en-US'],
    ).toBeUndefined()
  })

  it('requires confirmation before resetting an invocation override', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      invocationNames: { 'en-US': 'my coding agent' },
    })
    const before = readFileSync(configPath, 'utf8')
    const refused = captureIo()
    expect(
      await runInvocationReset({
        configPath,
        locale: 'en-US',
        json: true,
        io: refused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(refused.out)).toMatchObject({
      status: 'needs_confirmation',
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(existsSync(join(dir, 'skill-package'))).toBe(false)

    const accepted = captureIo()
    expect(
      await runInvocationReset({
        configPath,
        locale: 'en-US',
        yes: true,
        json: true,
        io: accepted.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (
        readConfig(configPath) as {
          alexa: { invocationNames: Record<string, string> }
        }
      ).alexa.invocationNames['en-US'],
    ).toBeUndefined()
    const model = JSON.parse(
      readFileSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'en-US.json'),
        'utf8',
      ),
    ) as { interactionModel: { languageModel: { invocationName: string } } }
    expect(model.interactionModel.languageModel.invocationName).toBe('my agent')
  })

  it('rejects unsafe invocation names', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    for (const phrase of [
      ['alexa', 'assistant'],
      ['my', 'agent', '2'],
      ['the', 'agent'],
    ]) {
      const capture = captureIo()
      expect(
        await runInvocationSet(phrase, {
          configPath,
          locale: 'en-US',
          json: true,
          io: capture.io,
          interactive: false,
        }),
      ).toBe(1)
      expect(parseJson(capture.out)).toMatchObject({
        error: { code: 'INVOCATION_INVALID' },
      })
    }
  })
})

describe('security management', () => {
  it('stores only a salted PIN hash and rejects confirm-write without a PIN', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const refused = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'claude',
        mode: 'confirm-write',
        json: true,
        io: refused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(refused.out)).toMatchObject({
      error: { code: 'SECURITY_PIN_REQUIRED' },
    })

    const pinCapture = captureIo()
    expect(
      await runSecurityPin({
        configPath,
        pin: '1234',
        json: true,
        io: pinCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      security: { pinHash: string; pinSalt: string }
    }
    expect(
      await verifyPin('1234', config.security.pinHash, config.security.pinSalt),
    ).toBe(true)
    expect(JSON.stringify(config)).not.toContain('1234')

    const modeCapture = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'claude',
        mode: 'confirm-write',
        json: true,
        io: modeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      (
        readConfig(configPath) as {
          agents: Record<string, { securityMode: string }>
        }
      ).agents['claude']?.securityMode,
    ).toBe('confirm-write')
  })

  it('requires --yes for auto mode and can clear the PIN', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      securityMode: 'read-only',
    })
    const autoRefused = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'claude',
        mode: 'auto',
        json: true,
        io: autoRefused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(autoRefused.out)).toMatchObject({
      status: 'needs_confirmation',
    })

    const autoAccepted = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'claude',
        mode: 'auto',
        yes: true,
        json: true,
        io: autoAccepted.io,
        interactive: false,
      }),
    ).toBe(0)

    const clearRefused = captureIo()
    expect(
      await runSecurityPin({
        configPath,
        clear: true,
        json: true,
        io: clearRefused.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(clearRefused.out)).toMatchObject({
      status: 'needs_confirmation',
    })
  })

  it('shows effective modes and their source without hashes', async () => {
    const dir = tempDir()
    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const configPath = writeCliConfig(dir, {
      securityMode: 'confirm-write',
      workspaces: {
        repo: {
          path: workspacePath,
          displayName: 'Repo',
          aliases: ['repo'],
          securityModeOverrides: { claude: 'auto' },
        },
      },
    })
    const capture = captureIo()
    expect(
      await runSecurityShow({
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(capture.out) as {
      data: Array<Record<string, unknown>>
    }
    expect(envelope.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: 'claude',
          workspaceId: null,
          mode: 'confirm-write',
          source: 'global default',
        }),
        expect.objectContaining({
          agentId: 'claude',
          workspaceId: 'repo',
          mode: 'auto',
          source: 'workspace override',
        }),
      ]),
    )
    expect(JSON.stringify(envelope)).not.toContain('pinHash')
  })
})

describe('setup', () => {
  it('completes a fresh non-interactive setup with known IDs', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'nested', 'config.json')
    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(capture.out)
    expect(envelope).toMatchObject({ status: 'ready', changed: true })
    const config = readConfig(configPath) as {
      alexa: {
        applicationId: string
        allowedUserIds: string[]
        enabledLocales: string[]
      }
      agents: Record<string, unknown>
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.test')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.test'])
    expect(config.alexa.enabledLocales).toEqual(['en-US'])
    expect(Object.keys(config.agents)).toEqual(['generic-cli'])
    expect(existsSync(join(dir, 'nested', 'setup.json'))).toBe(false)
    expect(
      statSync(join(dir, 'nested', 'skill-package', 'skill.json')).isFile(),
    ).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'nested', 'config.json')).mode & 0o777).toBe(
        0o600,
      )
    }
  })

  it('prints manual next steps exactly once in human mode', async () => {
    const manualDir = tempDir()
    const manualCapture = captureIo()
    expect(
      await runSetup({
        configPath: join(manualDir, 'config.json'),
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        io: manualCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    const manualText = manualCapture.out.join('\n')
    expect(
      manualText.split('NEXT STEPS — MANUAL ALEXA SKILL SETUP').length - 1,
    ).toBe(1)

    const readyDir = tempDir()
    const readyCapture = captureIo()
    expect(
      await runSetup({
        configPath: join(readyDir, 'config.json'),
        agent: ['generic-cli'],
        locale: ['en-US'],
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        yes: true,
        io: readyCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const readyText = readyCapture.out.join('\n')
    expect(readyText.split('AATA is configured locally.').length - 1).toBe(1)
  })

  it('writes resumable setup state without a runnable config, then resumes', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const first = captureIo()
    expect(
      await runSetup({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: first.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(first.out)).toMatchObject({
      status: 'needs_alexa_setup',
      changed: true,
    })
    expect(existsSync(configPath)).toBe(false)
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state).not.toBeNull()
    expect(state?.applicationId).toBeUndefined()
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(true)

    const resumed = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        json: true,
        io: resumed.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(resumed.out)).toMatchObject({ status: 'ready' })
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })

  it('fails actionably for resume without state', async () => {
    const dir = tempDir()
    const capture = captureIo()
    expect(
      await runSetup({
        configPath: join(dir, 'config.json'),
        resume: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: {
        code: 'SETUP_STATE_NOT_FOUND',
        message: "No resumable setup was found. Run 'aata setup' first.",
      },
    })
  })

  it('requires explicit agent and locale scope for a fresh non-interactive setup', async () => {
    const dir = tempDir()
    const capture = captureIo()
    expect(
      await runSetup({
        configPath: join(dir, 'config.json'),
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'SETUP_SCOPE_REQUIRED' },
    })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
  })

  it('dry-run writes nothing', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'new', 'config.json')
    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        dryRun: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const dryPayload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(dryPayload.status).toBe('planned')
    expect(dryPayload.changed).toBe(false)
    expect(dryPayload.actions.length).toBeGreaterThan(0)
    expect(existsSync(join(dir, 'new'))).toBe(false)
  })

  it('supports the interactive journey and reviews before applying', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    let planConfirmations = 0
    const prompt = scriptedPrompt({
      text: (options) => {
        if (options.message === 'CLI executable') {
          return process.execPath
        }
        if (options.message.startsWith('Argument template')) {
          return JSON.stringify([
            '-e',
            'console.log(process.argv[1])',
            '{{prompt}}',
          ])
        }
        if (options.message === 'Invocation name for en-US') {
          return 'my agent'
        }
        if (options.message.startsWith('Public HTTPS endpoint')) {
          return ''
        }
        if (options.message === 'Alexa Skill ID (applicationId)') {
          return 'amzn1.ask.skill.test'
        }
        if (options.message === 'Allowed Alexa user IDs (comma-separated)') {
          return 'amzn1.ask.account.test'
        }
        return options.defaultValue ?? null
      },
      confirm: (options) => {
        if (options.message === 'Apply these changes?') {
          planConfirmations += 1
          return true
        }
        if (
          options.message ===
          'Do you already know your Alexa Skill ID and user ID?'
        ) {
          return true
        }
        if (options.message === 'Add a workspace?') {
          return false
        }
        return options.initialValue ?? false
      },
      select: <T extends string>(options: {
        message: string
        options: ReadonlyArray<{ value: T }>
        initialValue?: T
      }) => {
        if (options.message === 'Default Alexa locale') {
          return 'en-US' as T
        }
        if (options.message === 'Output mode') {
          return 'text' as T
        }
        if (options.message === 'Default agent') {
          return 'generic-cli' as T
        }
        if (options.message === 'Default security mode') {
          return 'read-only' as T
        }
        return options.initialValue ?? options.options[0]?.value ?? null
      },
      multiselect: <T extends string>(options: {
        message: string
        options: ReadonlyArray<{ value: T }>
      }) => {
        if (options.message === 'Alexa locales to enable') {
          return ['en-US'] as T[]
        }
        if (options.message === 'Agent drivers to enable') {
          return ['generic-cli'] as T[]
        }
        return options.options.map((option) => option.value)
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({ status: 'ready' })
    expect(planConfirmations).toBe(1)
    const config = readConfig(configPath) as {
      alexa: { applicationId: string; allowedUserIds: string[] }
      agents: Record<string, unknown>
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.test')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.test'])
    expect(Object.keys(config.agents)).toEqual(['generic-cli'])
  })

  it('configures confirm-write with a PIN and refuses --yes without explicit scope', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        mode: 'confirm-write',
        pin: '1234',
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const config = readConfig(configPath) as {
      defaults: { securityMode: string }
      security: { pinHash: string; pinSalt: string }
    }
    expect(config.defaults.securityMode).toBe('confirm-write')
    expect(
      await verifyPin('1234', config.security.pinHash, config.security.pinSalt),
    ).toBe(true)

    const missingPin = captureIo()
    expect(
      await runSetup({
        configPath: join(tempDir(), 'config.json'),
        agent: ['generic-cli'],
        locale: ['en-US'],
        mode: 'confirm-write',
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        yes: true,
        json: true,
        io: missingPin.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missingPin.out)).toMatchObject({
      error: { code: 'SETUP_PIN_REQUIRED' },
    })
  })

  it('preserves existing selections on re-run and never adds new agents implicitly', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      enabledLocales: ['en-US'],
    })
    const before = readConfig(configPath) as { agents: Record<string, unknown> }
    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const after = readConfig(configPath) as { agents: Record<string, unknown> }
    expect(Object.keys(after.agents)).toEqual(Object.keys(before.agents))
  })

  it('preserves resumable state when pairing times out', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetup({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(1)
    const statePath = join(dir, 'setup.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      draft: { server: { port: number } }
    }
    state.draft.server.port = await freePort()
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      resume: true,
      applicationId: 'amzn1.ask.skill.test',
      endpointUrl: 'https://voice.example.test/alexa',
      pairingTimeoutMs: 80,
      json: true,
      io: capture.io,
      prompt: scriptedPrompt({}),
      interactive: true,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({ status: 'cancelled' })
    expect(loadSetupState(statePath)).not.toBeNull()
    expect(existsSync(configPath)).toBe(false)
  })

  it('captures one verified pairing candidate and still returns 403', async () => {
    const port = await freePort()
    const fixtureUrl = new URL(
      '../../../tests/fixtures/alexa/es-ES.json',
      import.meta.url,
    )
    const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    const envelope = fixture['askAgent']!
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.paired'
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const prompt = scriptedPrompt({
      confirm: () => true,
    })
    const flowPromise = runPairingFlow({
      applicationId: 'amzn1.ask.skill.test',
      host: '127.0.0.1',
      port,
      prompt,
      signatureVerifier: { verify: async () => undefined },
      timestampVerifier: { verify: async () => undefined },
      onListening: listening,
      timeoutMs: 5000,
    })
    await ready
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(envelope),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'pairing_required' })
    const result = await flowPromise
    expect(result.status).toBe('confirmed')
    if (result.status === 'confirmed') {
      expect(result.candidate.userId).toBe('amzn1.ask.account.paired')
    }
  })

  it('warns before waiting for pairing that an Alexa/Echo skill error is expected', async () => {
    const port = await freePort()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const prompt = scriptedPrompt({
      confirm: () => true,
    })
    const flowPromise = runPairingFlow({
      applicationId: 'amzn1.ask.skill.test',
      host: '127.0.0.1',
      port,
      prompt,
      signatureVerifier: { verify: async () => undefined },
      timestampVerifier: { verify: async () => undefined },
      onListening: listening,
      timeoutMs: 100,
    })
    await ready
    expect(prompt.logs).toContainEqual(
      expect.stringMatching(
        /^info:.*Alexa\/Echo will report a skill error during pairing.*HTTP 403/,
      ),
    )
    const result = await flowPromise
    expect(result.status).toBe('timed_out')
  })

  it('warns interactively when an incoming pairing request is rejected', async () => {
    const port = await freePort()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const prompt = scriptedPrompt({
      confirm: () => true,
    })
    const flowPromise = runPairingFlow({
      applicationId: 'amzn1.ask.skill.test',
      host: '127.0.0.1',
      port,
      prompt,
      signatureVerifier: {
        verify: async () => {
          throw new Error('bad signature secret')
        },
      },
      timestampVerifier: { verify: async () => undefined },
      onListening: listening,
      timeoutMs: 500,
    })
    await ready
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify({ secret: 'top-secret-body' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'pairing_required' })
    expect(await flowPromise).toEqual({ status: 'timed_out' })
    expect(prompt.logs).toContainEqual(
      'warn:Ignored an incoming POST /alexa request: Invalid Alexa request signature.',
    )
    expect(prompt.logs.join('\n')).not.toContain('top-secret-body')
  })

  it('deploys the skill interactively when the opt-in is accepted', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const publisher = fakeSkillPublisher()
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      json: true,
      io: capture.io,
      prompt: setupJourneyPrompt(true),
      interactive: true,
      tunnelDetector: noTunnel,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      nextSteps: string[]
    }
    expect(payload.status).toBe('needs_alexa_setup')
    expect(payload.nextSteps.join('\n')).toContain(
      `aata --config ${configPath} setup --resume`,
    )
    expect(publisher.calls).toContain('create')
    expect(publisher.calls).toContain('model:en-US')
    expect(publisher.calls).toContain('enable')
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.applicationId).toBe('amzn1.ask.skill.deployed')
    expect(state?.stage).toBe('console_ready')
    expect(existsSync(configPath)).toBe(false)
  })

  it('falls back to the manual console steps when opt-in deployment is declined', async () => {
    const dir = tempDir()
    const publisher = fakeSkillPublisher()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      json: true,
      io: capture.io,
      prompt: setupJourneyPrompt(false),
      interactive: true,
      tunnelDetector: noTunnel,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const nextSteps = payload.nextSteps.join('\n')
    expect(nextSteps).toContain('NEXT STEPS — MANUAL ALEXA SKILL SETUP')
    expect(nextSteps).toContain(
      `aata --config ${join(dir, 'config.json')} skill deploy`,
    )
    expect(publisher.calls).toEqual([])
    expect(
      loadSetupState(join(dir, 'setup.json'))?.applicationId,
    ).toBeUndefined()
  })

  it('degrades cleanly when opt-in deployment fails', async () => {
    const dir = tempDir()
    const publisher = fakeSkillPublisher({
      listVendors: async () => {
        throw new SkillPublisherError('COMMAND_FAILED', 'ask-cli failed')
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      json: true,
      io: capture.io,
      prompt: setupJourneyPrompt(true),
      interactive: true,
      tunnelDetector: noTunnel,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      nextSteps: string[]
    }
    expect(payload.status).toBe('needs_alexa_setup')
    const nextSteps = payload.nextSteps.join('\n')
    expect(nextSteps).toContain(
      'Warning: automatic skill deployment did not finish',
    )
    expect(nextSteps).toContain('NEXT STEPS — MANUAL ALEXA SKILL SETUP')
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state).not.toBeNull()
    expect(state?.applicationId).toBeUndefined()
  })

  it('never invokes ask-cli in --yes mode without --deploy-skill', async () => {
    const dir = tempDir()
    let availabilityChecks = 0
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => {
        availabilityChecks += 1
        return true
      },
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'needs_alexa_setup',
    })
    expect(availabilityChecks).toBe(0)
  })

  it('deploys with --yes --deploy-skill when endpoint and auth are available', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const publisher = fakeSkillPublisher()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(1)
    expect(publisher.calls).toContain('create')
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.applicationId).toBe('amzn1.ask.skill.deployed')
  })

  it('fails closed for --yes --deploy-skill without an endpoint and allows a corrected retry', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      tunnelDetector: noTunnel,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => fakeSkillPublisher(),
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_REQUIRED' },
    })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(loadSetupState(join(dir, 'setup.json'))).toBeNull()

    const publisher = fakeSkillPublisher()
    const retry = captureIo()
    const retryCode = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: retry.io,
      interactive: false,
      tunnelDetector: noTunnel,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(retryCode).toBe(1)
    expect(publisher.calls).toContain('create')
    expect(loadSetupState(join(dir, 'setup.json'))?.applicationId).toBe(
      'amzn1.ask.skill.deployed',
    )
  })

  it('fails closed for --yes --deploy-skill without ask-cli and leaves no partial state', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_NOT_INSTALLED' },
    })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(loadSetupState(join(dir, 'setup.json'))).toBeNull()
  })

  it('fails closed for --yes --deploy-skill with unauthenticated ask-cli and leaves no partial state', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => true,
      skillPublisherFactory: () =>
        fakeSkillPublisher({
          listVendors: async () => {
            throw new SkillPublisherError(
              'ASK_AUTH_REQUIRED',
              'ask-cli authentication expired',
            )
          },
        }),
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ASK_AUTH_REQUIRED' },
    })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(loadSetupState(join(dir, 'setup.json'))).toBeNull()
  })

  it('creates requested workspace directories when pairing is deferred', async () => {
    const dir = tempDir()
    const workspacePath = join(dir, 'new-workspace')
    const env = fakeAskEnv(dir)
    const publisher = fakeSkillPublisher()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      workspace: [workspacePath],
      createDirectory: true,
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(1)
    expect(publisher.calls).toContain('create')
    expect(statSync(workspacePath).isDirectory()).toBe(true)
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.applicationId).toBe('amzn1.ask.skill.deployed')
    expect(state?.draft).toMatchObject({
      workspaces: {
        'new-workspace': { path: workspacePath },
      },
    })

    const resumed = captureIo()
    const resumeCode = await runSetup({
      configPath: join(dir, 'config.json'),
      resume: true,
      userId: ['amzn1.ask.account.test'],
      json: true,
      io: resumed.io,
      interactive: false,
    })
    expect(resumeCode).toBe(0)
    expect(parseJson(resumed.out)).toMatchObject({ status: 'ready' })
    const config = readConfig(join(dir, 'config.json')) as {
      workspaces: Record<string, { path: string }>
    }
    expect(config.workspaces['new-workspace']?.path).toBe(workspacePath)
  })

  it('rejects a placeholder endpoint without --deploy-skill', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.test',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_INVALID' },
    })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })

  it('honors --yes --deploy-skill with an explicit --user-id and finalizes config.json', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    const publisher = fakeSkillPublisher()
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(publisher.calls).toContain('create')
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    const config = readConfig(join(dir, 'config.json')) as {
      alexa: { applicationId: string; allowedUserIds: string[] }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.deployed')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.test'])
  })

  it('re-syncs an existing config.json skill with --deploy-skill --yes', async () => {
    const dir = tempDir()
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
      applicationId: 'amzn1.ask.skill.existing',
      endpointUrl: 'https://voice.example.test/alexa',
      enabledLocales: ['en-US'],
      publishing: { binary: askFixture, profile: 'default' },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      deploySkill: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      alexa: { applicationId: string; publishing?: Record<string, unknown> }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.existing')
    expect(config.alexa.publishing).toMatchObject({
      profile: 'default',
      vendorId: 'VENDOR_1',
    })
    const log = readFileSync(join(dir, 'fake-ask-log.jsonl'), 'utf8')
    const calls = log
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[]
            tempFiles: Array<{ contents?: string }>
          },
      )
    const commands = calls.map((call) => call.args[1])
    expect(commands).toContain('update-skill-manifest')
    expect(commands).toContain('set-interaction-model')
    expect(commands).not.toContain('update-interaction-model')
    expect(commands).not.toContain('create-skill-for-vendor')
    const updateCall = calls.find(
      (call) => call.args[1] === 'update-skill-manifest',
    )
    const updatePayload = JSON.parse(
      updateCall?.tempFiles[0]?.contents ?? 'null',
    ) as { manifest: { manifestVersion: string } }
    expect(updatePayload.manifest.manifestVersion).toBe('1.0')
  })

  it('does not invoke ask-cli in --dry-run with --deploy-skill', async () => {
    const dir = tempDir()
    let availabilityChecks = 0
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      dryRun: true,
      json: true,
      io: capture.io,
      interactive: false,
      skillIsAvailable: () => {
        availabilityChecks += 1
        return true
      },
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'planned',
      changed: false,
    })
    expect(availabilityChecks).toBe(0)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })

  it('labels automated Amazon changes in the finalized setup plan', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir)
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      io: capture.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => fakeSkillPublisher(),
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(capture.err.join('\n')).toContain(
      'Amazon changes: automated development-stage deployment via ask-cli',
    )
    expect(capture.err.join('\n')).not.toContain('Amazon changes: manual')
  })

  it('reflects ask-cli deployment during --resume and hides the removed setup state path', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const env = fakeAskEnv(dir)
    const deployed = captureIo()
    const deployCode = await runSetup({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      yes: true,
      json: true,
      io: deployed.io,
      interactive: false,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => fakeSkillPublisher(),
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(deployCode).toBe(1)
    expect(loadSetupState(join(dir, 'setup.json'))?.draft).toMatchObject({
      alexa: { publishing: { profile: 'default', vendorId: 'VENDOR_1' } },
    })

    const resumed = captureIo()
    const resumeCode = await runSetup({
      configPath,
      resume: true,
      userId: ['amzn1.ask.account.test'],
      io: resumed.io,
      interactive: false,
    })
    expect(resumeCode).toBe(0)
    const plan = resumed.err.join('\n')
    expect(plan).toContain(
      'Amazon changes: automated development-stage deployment via ask-cli',
    )
    expect(plan).not.toContain('Amazon changes: manual')
    expect(plan).not.toContain('Setup state path:')
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    expect(existsSync(configPath)).toBe(true)
  })

  it('skips the Skill ID prompt during --resume when setup state has an applicationId', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const state = makeSetupState({
      stage: 'console_ready',
      applicationId: 'amzn1.ask.skill.existing',
      allowedUserIds: [],
      draft: {
        version: 1,
        server: { host: '127.0.0.1', port },
        localApi: { enabled: true, host: '127.0.0.1', port: port + 1 },
        alexa: {
          defaultLocale: 'en-US',
          enabledLocales: ['en-US'],
          invocationNames: {},
          endpointUrl: 'https://voice.example.test/alexa',
        },
        storage: { dbPath: join(dir, 'bridge.db') },
        defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
        agents: {
          claude: {
            driver: 'generic-cli',
            displayName: 'Claude',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {
              command: process.execPath,
              argsTemplate: [
                '-e',
                'console.log(process.argv[1])',
                '{{prompt}}',
              ],
            },
          },
        },
        workspaces: {},
      },
    })
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(state))
    const textPrompts: string[] = []
    const prompt = scriptedPrompt({
      text: (options) => {
        textPrompts.push(options.message)
        return options.defaultValue ?? null
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      resume: true,
      sslCert: 'Trusted',
      pairingTimeoutMs: 60,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
    })
    expect(code).toBe(0)
    expect(textPrompts).not.toContain('Alexa Skill ID (applicationId)')
    const resumedState = loadSetupState(join(dir, 'setup.json'))
    expect(resumedState?.applicationId).toBe('amzn1.ask.skill.existing')
    expect(resumedState?.draft).toMatchObject({
      alexa: { sslCertificateType: 'Trusted' },
    })
  })

  it('deploys interactively when identity is already complete', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir, {
      state: {
        locales: ['en-US'],
        invocationNames: { 'en-US': 'my agent' },
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Wildcard',
        enabled: true,
      },
    })
    let listVendorsCalls = 0
    const publisher = fakeSkillPublisher({
      listVendors: async () => {
        listVendorsCalls += 1
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
    })
    const confirmMessages: string[] = []
    let callsAtPlan: string[] | undefined
    let listVendorsAtPlan = 0
    const prompt = setupJourneyPrompt(true, {
      onConfirm: (message) => {
        confirmMessages.push(message)
        if (message.startsWith('Apply these changes and deploy')) {
          callsAtPlan = [...publisher.calls]
          listVendorsAtPlan = listVendorsCalls
        }
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.existing',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://voice.example.test/alexa',
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(confirmMessages).toContain(
      'Apply these changes and deploy the Alexa skill?',
    )
    expect(callsAtPlan).toEqual([])
    expect(listVendorsAtPlan).toBe(0)
    expect(listVendorsCalls).toBe(2)
    expect(publisher.calls).toContain('update')
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    const config = readConfig(join(dir, 'config.json')) as {
      alexa: { applicationId: string; allowedUserIds: string[] }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.existing')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.test'])
  })

  it('confirms the full plan before an explicit --deploy-skill changes Amazon', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir)
    let listVendorsCalls = 0
    const publisher = fakeSkillPublisher({
      listVendors: async () => {
        listVendorsCalls += 1
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
    })
    const confirmMessages: string[] = []
    let callsAtPlan: string[] | undefined
    let listVendorsAtPlan = 0
    const prompt = setupJourneyPrompt(true, {
      onConfirm: (message) => {
        confirmMessages.push(message)
        if (message.startsWith('Apply these changes and deploy')) {
          callsAtPlan = [...publisher.calls]
          listVendorsAtPlan = listVendorsCalls
        }
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.existing',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
      skillSleep: async () => undefined,
      skillNow: () => 0,
    })
    expect(code).toBe(0)
    expect(confirmMessages).toContain(
      'Apply these changes and deploy the Alexa skill?',
    )
    expect(callsAtPlan).toEqual([])
    expect(listVendorsAtPlan).toBe(0)
    expect(publisher.calls).toContain('update')
    expect(existsSync(join(dir, 'config.json'))).toBe(true)
  })

  it('declines the deploy plan before any Amazon or local mutation', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir)
    let listVendorsCalls = 0
    const publisher = fakeSkillPublisher({
      listVendors: async () => {
        listVendorsCalls += 1
        return [{ id: 'VENDOR_1', name: 'Fake Vendor', roles: [] }]
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.existing',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://voice.example.test/alexa',
      deploySkill: true,
      json: true,
      io: capture.io,
      prompt: setupJourneyPrompt(true, { planAnswer: false }),
      interactive: true,
      tunnelDetector: noTunnel,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => publisher,
    })
    expect(code).toBe(0)
    expect(publisher.calls).toEqual([])
    expect(listVendorsCalls).toBe(0)
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })

  it('once again skips the Skill ID prompt when resuming with an applicationId and completes pairing', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const state = makeSetupState({
      stage: 'console_ready',
      applicationId: 'amzn1.ask.skill.existing',
      allowedUserIds: [],
      draft: {
        version: 1,
        server: { host: '127.0.0.1', port },
        localApi: { enabled: true, host: '127.0.0.1', port: port + 1 },
        alexa: {
          defaultLocale: 'en-US',
          enabledLocales: ['en-US'],
          invocationNames: {},
          endpointUrl: 'https://voice.example.test/alexa',
        },
        storage: { dbPath: join(dir, 'bridge.db') },
        defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
        agents: {
          claude: {
            driver: 'generic-cli',
            displayName: 'Claude',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {
              command: process.execPath,
              argsTemplate: [
                '-e',
                'console.log(process.argv[1])',
                '{{prompt}}',
              ],
            },
          },
        },
        workspaces: {},
      },
    })
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(state))
    const fixtureUrl = new URL(
      '../../../tests/fixtures/alexa/es-ES.json',
      import.meta.url,
    )
    const fixture = JSON.parse(
      readFileSync(fixtureUrl, 'utf8').replaceAll(
        'amzn1.ask.skill.test',
        'amzn1.ask.skill.existing',
      ),
    ) as Record<string, Record<string, unknown>>
    const envelope = fixture['askAgent']!
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.paired'
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const textPrompts: string[] = []
    const prompt = scriptedPrompt({
      confirm: () => true,
      text: (options) => {
        textPrompts.push(options.message)
        return options.defaultValue ?? null
      },
    })
    const capture = captureIo()
    const flowPromise = runSetup({
      configPath,
      resume: true,
      pairingTimeoutMs: 5000,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      pairingSignatureVerifier: { verify: async () => undefined },
      pairingTimestampVerifier: { verify: async () => undefined },
      onPairingListening: listening,
    })
    await ready
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(envelope),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'pairing_required' })
    expect(await flowPromise).toBe(0)
    expect(textPrompts).not.toContain('Alexa Skill ID (applicationId)')
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    const config = readConfig(configPath) as {
      alexa: { applicationId: string; allowedUserIds: string[] }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.existing')
    expect(config.alexa.allowedUserIds).toContain('amzn1.ask.account.paired')
  })

  it('shows a tunnel suggestion during --resume when the endpoint is missing', async () => {
    const dir = tempDir()
    const port = await freePort()
    const state = makeSetupState({
      stage: 'console_ready',
      applicationId: 'amzn1.ask.skill.existing',
      allowedUserIds: [],
      draft: {
        version: 1,
        server: { host: '127.0.0.1', port },
        localApi: { enabled: true, host: '127.0.0.1', port: port + 1 },
        alexa: {
          defaultLocale: 'en-US',
          enabledLocales: ['en-US'],
          invocationNames: {},
        },
        storage: { dbPath: join(dir, 'bridge.db') },
        defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
        agents: {
          claude: {
            driver: 'generic-cli',
            displayName: 'Claude',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {
              command: process.execPath,
              argsTemplate: [
                '-e',
                'console.log(process.argv[1])',
                '{{prompt}}',
              ],
            },
          },
        },
        workspaces: {},
      },
    })
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(state))
    const textPrompts: string[] = []
    const prompt = scriptedPrompt({
      confirm: () => true,
      text: (options) => {
        textPrompts.push(options.message)
        return options.defaultValue ?? null
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      resume: true,
      pairingTimeoutMs: 60,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: async () => ({
        kind: 'tailscale',
        suggestedEndpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
        suggestedSslCertificateType: 'Trusted',
        funnelActive: false,
        startCommand: 'tailscale funnel 3456',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
      }),
    })
    expect(code).toBe(0)
    expect(textPrompts).toContain('Public HTTPS endpoint ending in /alexa')
    expect(prompt.notes.join('\n')).toContain(
      'Tailscale MagicDNS: https://my-mac.tail1234.ts.net/alexa',
    )
    expect(loadSetupState(join(dir, 'setup.json'))?.draft).toMatchObject({
      alexa: { endpointUrl: 'https://my-mac.tail1234.ts.net/alexa' },
    })
  })

  it('rejects the placeholder in the interactive setup endpoint validator', async () => {
    const dir = tempDir()
    let placeholderError: string | Error | undefined
    let validError: string | Error | undefined
    const prompt = setupJourneyPrompt(false, {
      onEndpointPrompt: (options) => {
        placeholderError = options.validate?.(
          SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
        )
        validError = options.validate?.('https://voice.example.test/alexa')
      },
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
    })
    expect(code).toBe(0)
    expect(placeholderError).toBe(PLACEHOLDER_ENDPOINT_MESSAGE)
    expect(validError).toBeUndefined()
    expect(loadSetupState(join(dir, 'setup.json'))?.draft).toMatchObject({
      alexa: { endpointUrl: 'https://voice.example.test/alexa' },
    })
  })

  it('does not persist a placeholder returned by the interactive prompt adapter', async () => {
    const dir = tempDir()
    const prompt = setupJourneyPrompt(false, {
      endpointAnswer: () => SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
    })
    expect(code).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({ status: 'cancelled' })
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })

  it('shows the Tailscale suggestion inside the setup endpoint prompt', async () => {
    const dir = tempDir()
    const prompt = setupJourneyPrompt(false)
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: async () => ({
        kind: 'tailscale',
        suggestedEndpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
        suggestedSslCertificateType: 'Trusted',
        funnelActive: false,
        startCommand: 'tailscale funnel 3456',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
      }),
      skillIsAvailable: () => true,
      skillPublisherFactory: () => fakeSkillPublisher(),
    })
    expect(code).toBe(0)
    expect(prompt.notes.join('\n')).toContain(
      'Tailscale MagicDNS: https://my-mac.tail1234.ts.net/alexa',
    )
    expect(prompt.logs.join('\n')).not.toContain(
      'Amazon account changes remain manual',
    )
    expect(prompt.logs.join('\n')).toContain('ask-cli')
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.draft).toMatchObject({
      alexa: { endpointUrl: 'https://my-mac.tail1234.ts.net/alexa' },
    })
  })

  it('pre-selects detected local agents in catalog order and configures accepted defaults', async () => {
    const dir = tempDir()
    const detectedReverseOrder = [
      'antigravity',
      'hermes',
      'codex',
      'opencode',
      'claude-code',
    ] as const
    let agentInitialValues: readonly string[] | undefined
    const prompt = scriptedPrompt({
      text: (options) => options.defaultValue ?? '',
      password: () => '',
      confirm: () => false,
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
      multiselect: (options) => {
        if (options.message === 'Alexa locales to enable') {
          return ['en-US'] as never
        }
        if (options.message === 'Agent drivers to enable') {
          agentInitialValues = options.initialValues
          return [...(options.initialValues ?? [])] as never
        }
        return options.options.map((option) => option.value) as never
      },
    })
    const result = await runSetupPromptJourney({
      prompt,
      draft: {},
      configPath: join(dir, 'config.json'),
      existingConfig: false,
      detectedAgents: new Set(detectedReverseOrder),
      allowedUserIds: [],
      tunnelDetector: noTunnel,
      detectOpenCodeVersion: async () => ({
        ok: false,
        code: 'OPENCODE_BINARY_NOT_FOUND',
        reason: 'missing',
      }),
    })
    expect(result.cancelled).toBe(false)
    expect(agentInitialValues).toEqual([
      'claude-code',
      'opencode',
      'codex',
      'hermes',
      'antigravity',
    ])
    const agents = result.draft['agents'] as Record<
      string,
      { enabled: boolean; driver: string }
    >
    expect(Object.keys(agents)).toEqual([
      'claude-code',
      'opencode',
      'codex',
      'hermes',
      'antigravity',
    ])
    expect(result.draft['defaults']).toMatchObject({ agentId: 'claude-code' })
  })

  it('keeps configured agents selected instead of detected ones when reconfiguring', async () => {
    const dir = tempDir()
    let agentInitialValues: readonly string[] | undefined
    const draft = {
      agents: {
        claude: {
          driver: 'claude-code',
          displayName: 'Claude Code',
          aliases: ['claude'],
          enabled: true,
          driverConfig: { command: 'claude' },
        },
        codex: {
          driver: 'codex',
          displayName: 'Codex',
          aliases: ['codex'],
          enabled: false,
          driverConfig: { command: 'codex' },
        },
      },
    }
    const prompt = scriptedPrompt({
      text: (options) => options.defaultValue ?? '',
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
      multiselect: (options) => {
        if (options.message === 'Which sections do you want to review?') {
          return ['Agents'] as never
        }
        if (options.message === 'Agent drivers to enable') {
          agentInitialValues = options.initialValues
          return [...(options.initialValues ?? [])] as never
        }
        return options.options.map((option) => option.value) as never
      },
    })
    const result = await runSetupPromptJourney({
      prompt,
      draft,
      configPath: join(dir, 'config.json'),
      existingConfig: true,
      detectedAgents: new Set([
        'claude-code',
        'codex',
        'opencode',
        'hermes',
        'antigravity',
      ]),
      allowedUserIds: [],
    })
    expect(result.cancelled).toBe(false)
    expect(agentInitialValues).toEqual(['claude-code'])
    const agents = result.draft['agents'] as Record<
      string,
      { enabled: boolean; driver: string }
    >
    expect(agents['claude']).toMatchObject({
      driver: 'claude-code',
      enabled: true,
    })
    expect(agents['codex']).toMatchObject({
      driver: 'codex',
      enabled: false,
    })
    expect(agents['opencode']).toBeUndefined()
  })

  it('does not pre-select detected agents when existing configured agents are all disabled', async () => {
    const dir = tempDir()
    let agentInitialValues: readonly string[] | undefined
    const draft = {
      agents: {
        claude: {
          driver: 'claude-code',
          displayName: 'Claude Code',
          aliases: ['claude'],
          enabled: false,
          driverConfig: { command: 'claude' },
        },
      },
    }
    const prompt = scriptedPrompt({
      text: (options) => options.defaultValue ?? '',
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
      multiselect: (options) => {
        if (options.message === 'Which sections do you want to review?') {
          return ['Agents'] as never
        }
        if (options.message === 'Agent drivers to enable') {
          agentInitialValues = options.initialValues
          return ['claude-code'] as never
        }
        return options.options.map((option) => option.value) as never
      },
    })
    const result = await runSetupPromptJourney({
      prompt,
      draft,
      configPath: join(dir, 'config.json'),
      existingConfig: true,
      detectedAgents: new Set(['claude-code', 'opencode', 'codex']),
      allowedUserIds: [],
    })
    expect(result.cancelled).toBe(false)
    expect(agentInitialValues).toEqual([])
    const agents = result.draft['agents'] as Record<
      string,
      { enabled: boolean; driver: string }
    >
    expect(Object.keys(agents)).toEqual(['claude'])
    expect(agents['claude']).toMatchObject({
      driver: 'claude-code',
      enabled: true,
    })
  })

  it.skipIf(process.platform === 'win32')(
    'detects local binaries from PATH and pre-selects them in runSetup',
    async () => {
      const dir = tempDir()
      const binDir = tempDir()
      const homeDir = tempDir()
      for (const binary of ['claude', 'codex']) {
        const file = join(binDir, binary)
        writeFileSync(file, '#!/bin/sh\nexit 0\n')
        chmodSync(file, 0o755)
      }
      const previousPath = process.env['PATH']
      const previousHome = process.env['HOME']
      process.env['PATH'] = binDir
      process.env['HOME'] = homeDir

      let agentInitialValues: readonly string[] | undefined
      let agentHints: Record<string, string | undefined> = {}
      const prompt = scriptedPrompt({
        text: (options) => {
          if (options.message === 'Invocation name for en-US') {
            return 'my agent'
          }
          if (options.message.startsWith('Public HTTPS endpoint')) {
            return ''
          }
          if (options.message === 'Alexa Skill ID (applicationId)') {
            return 'amzn1.ask.skill.test'
          }
          if (options.message === 'Allowed Alexa user IDs (comma-separated)') {
            return 'amzn1.ask.account.test'
          }
          return options.defaultValue ?? ''
        },
        confirm: (options) => {
          if (
            options.message ===
              'Do you already know your Alexa Skill ID and user ID?' ||
            options.message === 'Apply these changes?'
          ) {
            return true
          }
          return options.initialValue ?? false
        },
        select: (options) =>
          options.initialValue ?? options.options[0]?.value ?? null,
        multiselect: (options) => {
          if (options.message === 'Alexa locales to enable') {
            return ['en-US'] as never
          }
          if (options.message === 'Agent drivers to enable') {
            agentInitialValues = options.initialValues
            agentHints = Object.fromEntries(
              options.options.map((option) => [option.value, option.hint]),
            )
            return [...(options.initialValues ?? [])] as never
          }
          return options.options.map((option) => option.value) as never
        },
      })
      try {
        const configPath = join(dir, 'config.json')
        const capture = captureIo()
        const code = await runSetup({
          configPath,
          json: true,
          io: capture.io,
          prompt,
          interactive: true,
          tunnelDetector: noTunnel,
        })
        expect(code).toBe(0)
        expect(agentInitialValues).toEqual(['claude-code', 'codex'])
        expect(agentHints['claude-code']).toBe('detected')
        expect(agentHints['codex']).toBe('detected')
        const config = readConfig(configPath) as {
          agents: Record<string, { driver: string; enabled: boolean }>
        }
        expect(Object.keys(config.agents)).toEqual(['claude-code', 'codex'])
        expect(config.agents['claude-code']).toMatchObject({
          driver: 'claude-code',
          enabled: true,
        })
        expect(config.agents['codex']).toMatchObject({
          driver: 'codex',
          enabled: true,
        })
      } finally {
        if (previousPath === undefined) {
          delete process.env['PATH']
        } else {
          process.env['PATH'] = previousPath
        }
        if (previousHome === undefined) {
          delete process.env['HOME']
        } else {
          process.env['HOME'] = previousHome
        }
      }
    },
  )
})

describe('human table output', () => {
  it('renders aligned human locale, invocation, and security tables', async () => {
    const dir = tempDir()
    const workspacePath = join(dir, 'repo')
    mkdirSync(workspacePath)
    const configPath = writeCliConfig(dir, {
      enabledLocales: ['en-US', 'es-ES'],
      defaultLocale: 'en-US',
      workspaces: {
        repo: {
          path: workspacePath,
          displayName: 'Repo',
          aliases: ['repo'],
          securityModeOverrides: {},
        },
      },
    })

    const localesCapture = captureIo()
    expect(
      await runLocalesList({
        configPath,
        io: localesCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(localesCapture.out.join('\n')).not.toContain('\t')
    expect(localesCapture.out[0]).toMatch(
      /^LOCALE\s+ENABLED\s+DEFAULT\s+LABEL$/,
    )
    expect(localesCapture.out[1]?.indexOf('true')).toBe(
      localesCapture.out[0]?.indexOf('ENABLED'),
    )

    const invocationCapture = captureIo()
    expect(
      await runInvocationShow({
        configPath,
        io: invocationCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(invocationCapture.out.join('\n')).not.toContain('\t')
    expect(invocationCapture.out[0]).toMatch(/^LOCALE\s+INVOCATION\s+SOURCE$/)
    expect(invocationCapture.out[1]?.indexOf('my agent')).toBe(
      invocationCapture.out[0]?.indexOf('INVOCATION'),
    )

    const securityCapture = captureIo()
    expect(
      await runSecurityShow({
        configPath,
        io: securityCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(securityCapture.out.join('\n')).not.toContain('\t')
    expect(securityCapture.out[0]).toMatch(
      /^AGENT\s+WORKSPACE\s+MODE\s+SOURCE$/,
    )
    expect(securityCapture.out[1]?.indexOf('read-only')).toBe(
      securityCapture.out[0]?.indexOf('MODE'),
    )
  })
})

describe('setup endpoint normalization notices', () => {
  it('emits the setup notice only after applying the normalized endpoint', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const success = captureIo()
    const code = await runSetup({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.test',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://example.com/alexa/',
      yes: true,
      io: success.io,
      interactive: false,
    })
    expect(code).toBe(0)
    expect(success.err.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    expect(success.out.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    expect(
      (readConfig(configPath) as { alexa: { endpointUrl: string } }).alexa
        .endpointUrl,
    ).toBe('https://example.com/alexa')

    const failed = captureIo()
    const failedDir = tempDir()
    expect(
      await runSetup({
        configPath: join(failedDir, 'config.json'),
        agent: ['generic-cli'],
        locale: ['en-US'],
        applicationId: 'amzn1.ask.skill.test',
        userId: ['amzn1.ask.account.test'],
        endpointUrl: 'https://example.com/alexa/',
        sslCert: 'not-a-cert',
        yes: true,
        io: failed.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(failed.err.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(failed.out.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
  })

  it('does not emit the setup notice when the plan is cancelled', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir)
    const capture = captureIo()
    const code = await runSetup({
      configPath: join(dir, 'config.json'),
      agent: ['generic-cli'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.existing',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://example.com/alexa/',
      deploySkill: true,
      io: capture.io,
      prompt: setupJourneyPrompt(true, { planAnswer: false }),
      interactive: true,
      tunnelDetector: noTunnel,
      skillEnv: env,
      skillIsAvailable: () => true,
      skillPublisherFactory: () => fakeSkillPublisher(),
    })
    expect(code).toBe(0)
    expect(capture.err.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(capture.out.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(existsSync(join(dir, 'config.json'))).toBe(false)
  })

  it('emits the resume notice only when resume writes the normalized endpoint', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const success = captureIo()
    const code = await runSetup({
      configPath,
      resume: true,
      applicationId: 'amzn1.ask.skill.test',
      userId: ['amzn1.ask.account.test'],
      endpointUrl: 'https://example.com/alexa/',
      io: success.io,
      interactive: false,
    })
    expect(code).toBe(0)
    expect(success.err.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    expect(success.out.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    expect(
      (readConfig(configPath) as { alexa: { endpointUrl: string } }).alexa
        .endpointUrl,
    ).toBe('https://example.com/alexa')

    const cancelDir = tempDir()
    const cancelConfig = join(cancelDir, 'config.json')
    expect(
      await runSetupInit({
        configPath: cancelConfig,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const statePath = join(cancelDir, 'setup.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      draft: { server: { port: number } }
    }
    state.draft.server.port = await freePort()
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)

    const cancelled = captureIo()
    const cancelCode = await runSetup({
      configPath: cancelConfig,
      resume: true,
      applicationId: 'amzn1.ask.skill.test',
      endpointUrl: 'https://example.com/alexa/',
      pairingTimeoutMs: 60,
      io: cancelled.io,
      prompt: scriptedPrompt({}),
      interactive: true,
    })
    expect(cancelCode).toBe(0)
    expect(cancelled.err.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(cancelled.out.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(loadSetupState(statePath)).not.toBeNull()
  })

  it('emits the notice for an interactively normalized resume endpoint', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const state = makeSetupState({
      stage: 'console_ready',
      applicationId: 'amzn1.ask.skill.existing',
      allowedUserIds: [],
      draft: {
        version: 1,
        server: { host: '127.0.0.1', port },
        localApi: { enabled: true, host: '127.0.0.1', port: port + 1 },
        alexa: {
          defaultLocale: 'en-US',
          enabledLocales: ['en-US'],
          invocationNames: {},
        },
        storage: { dbPath: join(dir, 'bridge.db') },
        defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
        agents: {
          claude: {
            driver: 'generic-cli',
            displayName: 'Claude',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {
              command: process.execPath,
              argsTemplate: [
                '-e',
                'console.log(process.argv[1])',
                '{{prompt}}',
              ],
            },
          },
        },
        workspaces: {},
      },
    })
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(state))
    const fixtureUrl = new URL(
      '../../../tests/fixtures/alexa/es-ES.json',
      import.meta.url,
    )
    const fixture = JSON.parse(
      readFileSync(fixtureUrl, 'utf8').replaceAll(
        'amzn1.ask.skill.test',
        'amzn1.ask.skill.existing',
      ),
    ) as Record<string, Record<string, unknown>>
    const envelope = fixture['askAgent']!
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = 'amzn1.ask.account.paired'
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const textPrompts: string[] = []
    const prompt = scriptedPrompt({
      confirm: () => true,
      text: (options) => {
        textPrompts.push(options.message)
        if (options.message.startsWith('Public HTTPS endpoint')) {
          return 'https://example.com/alexa/'
        }
        return options.defaultValue ?? null
      },
    })
    const capture = captureIo()
    const flowPromise = runSetup({
      configPath,
      resume: true,
      pairingTimeoutMs: 5000,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
      pairingSignatureVerifier: { verify: async () => undefined },
      pairingTimestampVerifier: { verify: async () => undefined },
      onPairingListening: listening,
    })
    await ready
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(envelope),
    })
    expect(response.status).toBe(403)
    expect(await flowPromise).toBe(0)
    expect(textPrompts).toContain('Public HTTPS endpoint ending in /alexa')
    const notice =
      'Normalized endpoint URL trailing slash: https://example.com/alexa'
    expect(capture.err.join('\n')).toContain(notice)
    expect(capture.out.join('\n')).toContain(notice)
    expect(capture.err.join('\n').split(notice)).toHaveLength(2)
    expect(capture.out.join('\n').split(notice)).toHaveLength(2)
    const config = readConfig(configPath) as {
      alexa: { endpointUrl: string }
    }
    expect(config.alexa.endpointUrl).toBe('https://example.com/alexa')
  })

  it('suppresses the interactive resume notice when pairing is cancelled', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const statePath = join(dir, 'setup.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      draft: { server: { port: number } }
    }
    state.draft.server.port = await freePort()
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)

    const prompt = scriptedPrompt({
      text: (options) =>
        options.message.startsWith('Public HTTPS endpoint')
          ? 'https://example.com/alexa/'
          : null,
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      resume: true,
      applicationId: 'amzn1.ask.skill.existing',
      pairingTimeoutMs: 60,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
    })
    expect(code).toBe(0)
    expect(capture.err.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
    expect(capture.out.join('\n')).not.toContain(
      'Normalized endpoint URL trailing slash',
    )
  })
})

describe('Antigravity CLI integration', () => {
  const antigravityFixture = fileURLToPath(
    new URL(
      '../../drivers/test/fixtures/antigravity-mock.mjs',
      import.meta.url,
    ),
  )

  function antigravitySetupPrompt(onHint: (hint: string | undefined) => void) {
    return scriptedPrompt({
      text: (options) => {
        if (options.message === 'Invocation name for en-US') {
          return 'my agent'
        }
        if (options.message.startsWith('Public HTTPS endpoint')) {
          return ''
        }
        if (options.message === 'Alexa Skill ID (applicationId)') {
          return 'amzn1.ask.skill.test'
        }
        if (options.message === 'Allowed Alexa user IDs (comma-separated)') {
          return 'amzn1.ask.account.test'
        }
        if (options.message === 'Optional Antigravity model') {
          return ''
        }
        return options.defaultValue ?? null
      },
      confirm: (options) => {
        if (options.message === 'Apply these changes?') {
          return true
        }
        if (
          options.message ===
          'Do you already know your Alexa Skill ID and user ID?'
        ) {
          return true
        }
        if (options.message === 'Add a workspace?') {
          return false
        }
        return options.initialValue ?? false
      },
      select: <T extends string>(options: {
        message: string
        options: ReadonlyArray<{ value: T }>
        initialValue?: T
      }) => {
        if (options.message === 'Default Alexa locale') {
          return 'en-US' as T
        }
        if (options.message === 'Output mode') {
          return 'text' as T
        }
        if (options.message === 'Default agent') {
          return 'antigravity' as T
        }
        if (options.message === 'Default security mode') {
          return 'read-only' as T
        }
        if (options.message === 'Optional Antigravity reasoning effort') {
          return '' as T
        }
        return options.initialValue ?? options.options[0]?.value ?? null
      },
      multiselect: <T extends string>(options: {
        message: string
        options: ReadonlyArray<{ value: T; hint?: string }>
      }) => {
        if (options.message === 'Alexa locales to enable') {
          return ['en-US'] as T[]
        }
        if (options.message === 'Agent drivers to enable') {
          onHint(
            options.options.find((option) => option.value === 'antigravity')
              ?.hint,
          )
          return ['antigravity'] as T[]
        }
        return options.options.map((option) => option.value)
      },
    })
  }

  async function runAntigravityInteractiveSetup(): Promise<{
    hint: string | undefined
    config: {
      agents: Record<string, { driverConfig: Record<string, unknown> }>
    }
  }> {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    let hint: string | undefined
    const prompt = antigravitySetupPrompt((value) => {
      hint = value
    })
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      json: true,
      io: capture.io,
      prompt,
      interactive: true,
      tunnelDetector: noTunnel,
    })
    expect(code).toBe(0)
    return {
      hint,
      config: readConfig(configPath) as {
        agents: Record<string, { driverConfig: Record<string, unknown> }>
      },
    }
  }

  it('exposes the Antigravity template and applies agents add flags', async () => {
    const template = agentTemplateFor('antigravity')
    expect(template).toMatchObject({
      kind: 'antigravity',
      displayName: 'Antigravity',
      defaultId: 'antigravity',
      defaultAliases: ['antigravity', 'agy'],
      defaultConfig: { agyBinary: 'agy', sandbox: false },
      detectionBinaries: ['agy'],
      note: 'Requires Antigravity CLI (agy >= 1.5.5) signed in on this host (run "agy login" first).',
    })
    expect(template.fields.map((field) => field.key)).toEqual([
      'agyBinary',
      'model',
      'effort',
      'sandbox',
    ])
    expect(
      template.fields.find((field) => field.key === 'sandbox'),
    ).toMatchObject({
      kind: 'boolean',
      label: 'Enable Antigravity terminal sandbox (--sandbox)',
    })
    expect(
      template.fields.find((field) => field.key === 'model'),
    ).toMatchObject({
      kind: 'text',
      hint: 'Leave blank to use the CLI default. Run "agy models" to list models.',
    })

    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runAgentsAdd({
      configPath,
      driver: 'antigravity',
      agyBinary: antigravityFixture,
      model: 'agy-pro',
      effort: 'high',
      sandbox: true,
      env: ['AGY_EXTRA=1'],
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      agents: Record<
        string,
        {
          driver: string
          displayName: string
          aliases: string[]
          driverConfig: Record<string, unknown>
        }
      >
    }
    expect(config.agents['antigravity']).toMatchObject({
      driver: 'antigravity',
      displayName: 'Antigravity',
      aliases: ['antigravity', 'agy'],
      driverConfig: {
        agyBinary: antigravityFixture,
        model: 'agy-pro',
        effort: 'high',
        sandbox: true,
        env: { AGY_EXTRA: '1' },
        addDirs: [],
        acpInitTimeoutMs: 15000,
        requireMidRunPin: false,
        mcpServers: [],
      },
    })
  })

  it('leaves effort unset when the interactive Antigravity choice is blank', async () => {
    const template = agentTemplateFor('antigravity')
    const config = structuredClone(template.defaultConfig) as Record<
      string,
      unknown
    >
    let effortOptions:
      ReadonlyArray<{ value: string; label: string }> | undefined
    const prompt = scriptedPrompt({
      text: (options) =>
        options.message === 'Optional Antigravity model'
          ? ''
          : (options.defaultValue ?? ''),
      select: (options) => {
        if (options.message === 'Optional Antigravity reasoning effort') {
          effortOptions = options.options
        }
        return options.options[0]?.value ?? null
      },
      confirm: () => false,
    })
    expect(await promptAgentConfiguration(prompt, template, config)).toBe(true)
    expect(effortOptions).toContainEqual({
      value: '',
      label: '(CLI default)',
    })
    expect(config).not.toHaveProperty('effort')
    expect(config).not.toHaveProperty('model')
    expect(config['sandbox']).toBe(false)
    expect(config['agyBinary']).toBe('agy')
  })

  it('detects agy during interactive setup', async () => {
    const binDir = tempDir()
    symlinkSync(antigravityFixture, join(binDir, 'agy'))
    const previousPath = process.env['PATH']
    process.env['PATH'] = `${binDir}:${previousPath ?? ''}`
    try {
      const { hint, config } = await runAntigravityInteractiveSetup()
      expect(hint).toBe('detected')
      expect(config.agents['antigravity']?.driverConfig).toMatchObject({
        agyBinary: 'agy',
        sandbox: false,
      })
      expect(config.agents['antigravity']?.driverConfig).not.toHaveProperty(
        'effort',
      )
    } finally {
      if (previousPath === undefined) {
        delete process.env['PATH']
      } else {
        process.env['PATH'] = previousPath
      }
    }
  })

  it.each(['.local/bin/agy', '.gemini/bin/agy'])(
    'detects agy from ~/%s when it is absent from PATH',
    async (relativeBinary) => {
      const homeDir = tempDir()
      const binary = join(homeDir, relativeBinary)
      mkdirSync(dirname(binary), { recursive: true })
      symlinkSync(antigravityFixture, binary)
      const nodeDir = tempDir()
      symlinkSync(process.execPath, join(nodeDir, 'node'))
      const previousHome = process.env['HOME']
      const previousPath = process.env['PATH']
      process.env['HOME'] = homeDir
      process.env['PATH'] = nodeDir
      try {
        const { hint, config } = await runAntigravityInteractiveSetup()
        expect(hint).toBe('detected')
        expect(config.agents['antigravity']?.driverConfig).toMatchObject({
          agyBinary: 'agy',
          sandbox: false,
        })
      } finally {
        if (previousHome === undefined) {
          delete process.env['HOME']
        } else {
          process.env['HOME'] = previousHome
        }
        if (previousPath === undefined) {
          delete process.env['PATH']
        } else {
          process.env['PATH'] = previousPath
        }
      }
    },
  )

  it('configures effort and sandbox through agents configure fields', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    expect(
      await runAgentsAdd({
        configPath,
        driver: 'antigravity',
        agyBinary: antigravityFixture,
        effort: 'low',
        sandbox: true,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const { runAgentsConfigure } = await import('../src/commands/agents.js')
    const capture = captureIo()
    const code = await runAgentsConfigure('antigravity', {
      configPath,
      effort: 'xhigh',
      sandbox: false,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      agents: { antigravity: { driverConfig: Record<string, unknown> } }
    }
    expect(config.agents.antigravity.driverConfig).toMatchObject({
      effort: 'xhigh',
      sandbox: false,
    })
  })

  it('doctor inspects healthy and unsupported-version Antigravity agents', async () => {
    const healthyDir = tempDir()
    const healthyConfig = writeCliConfig(healthyDir)
    expect(
      await runAgentsAdd({
        configPath: healthyConfig,
        driver: 'antigravity',
        agyBinary: antigravityFixture,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const healthyReport = await diagnose({ configPath: healthyConfig })
    const healthyCheck = healthyReport.checks.find(
      (check) => check.name === 'driver:antigravity',
    )
    expect(healthyCheck).toMatchObject({ status: 'pass' })
    expect(healthyCheck?.detail).toContain(`binary=${antigravityFixture}`)
    expect(healthyCheck?.detail).toContain('version=1.5.32')
    expect(healthyCheck?.detail).toContain('transport=acp')

    const unsupportedDir = tempDir()
    const unsupportedConfig = writeCliConfig(unsupportedDir)
    expect(
      await runAgentsAdd({
        configPath: unsupportedConfig,
        driver: 'antigravity',
        agyBinary: antigravityFixture,
        env: ['AGY_MOCK_VERSION=1.5.4'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const unsupportedReport = await diagnose({
      configPath: unsupportedConfig,
    })
    const unsupportedCheck = unsupportedReport.checks.find(
      (check) => check.name === 'driver:antigravity',
    )
    expect(unsupportedCheck).toMatchObject({ status: 'fail' })
    expect(unsupportedCheck?.detail).toContain(
      'ANTIGRAVITY_VERSION_UNSUPPORTED',
    )
    expect(unsupportedCheck?.detail).toContain('1.5.4')
    expect(unsupportedReport.ok).toBe(false)
  })
})

describe('doctor skill publisher', () => {
  it('passes when ask-cli is installed and authenticated', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir)
    await withAskEnv(env, async () => {
      const configPath = writeCliConfig(dir, {
        publishing: { binary: askFixture, profile: 'default' },
      })
      const report = await diagnose({ configPath })
      expect(
        report.checks.find((check) => check.name === 'skill:ask-cli'),
      ).toMatchObject({ status: 'pass' })
      expect(report.ok).toBe(true)
    })
  })

  it('warns but never fails when ask-cli authentication is invalid', async () => {
    const dir = tempDir()
    const env = fakeAskEnv(dir, { scenario: 'auth-fail' })
    await withAskEnv(env, async () => {
      const configPath = writeCliConfig(dir, {
        publishing: { binary: askFixture, profile: 'default' },
      })
      const report = await diagnose({ configPath })
      expect(
        report.checks.find((check) => check.name === 'skill:ask-cli'),
      ).toMatchObject({ status: 'warn' })
      expect(report.ok).toBe(true)
    })
  })

  it('stays silent for manual-console users', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const report = await diagnose({ configPath })
    expect(
      report.checks.find((check) => check.name === 'skill:ask-cli'),
    ).toBeUndefined()
  })
})

describe('start', () => {
  it('starts both listeners and cleans up through the started hook', async () => {
    const dir = tempDir()
    const serverPort = await freePort()
    let localPort = await freePort()
    while (localPort === serverPort) {
      localPort = await freePort()
    }
    const configPath = writeCliConfig(dir, { serverPort, localPort })
    let started = false
    const code = await runStart({
      configPath,
      manageSignals: false,
      logger: false,
      log: () => undefined,
      onStarted: async ({ runtime, servers }) => {
        started = true
        try {
          expect(servers.publicApp.server.listening).toBe(true)
          expect(servers.localApp.server.listening).toBe(true)
        } finally {
          await runtime.jobManager.shutdown()
          await servers.close()
          runtime.store.close()
        }
      },
    })
    expect(code).toBe(0)
    expect(started).toBe(true)
  })

  it('returns 1 for a missing config', async () => {
    const dir = tempDir()
    expect(
      await runStart({
        configPath: join(dir, 'missing.json'),
        manageSignals: false,
        logger: false,
        log: () => undefined,
      }),
    ).toBe(1)
  })

  it('validates port flags before loading config', async () => {
    for (const [flag, value, expected] of [
      ['port', Number.NaN, 'Invalid --port value "NaN".'],
      ['port', 70000, 'Invalid --port value "70000".'],
      ['localPort', 0, 'Invalid --local-port value "0".'],
    ] as const) {
      const lines: string[] = []
      const code = await runStart({
        configPath: join(tempDir(), 'missing.json'),
        [flag]: value,
        manageSignals: false,
        logger: false,
        errorLog: (line) => lines.push(line),
      })
      expect(code, expected).toBe(1)
      expect(lines.join('\n'), expected).toContain(expected)
      expect(lines.join('\n'), expected).not.toContain('Cannot load config')
    }
  })

  it('writes startup errors to errorLog instead of stdout', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      driver: 'http-agent',
      driverConfig: { baseUrl: 'not-a-url' },
    })
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    const code = await runStart({
      configPath,
      manageSignals: false,
      logger: false,
      log: (line) => stdoutLines.push(line),
      errorLog: (line) => stderrLines.push(line),
    })
    expect(code).toBe(1)
    expect(stderrLines.join('\n')).toContain('Failed to start bridge:')
    expect(stdoutLines.join('\n')).not.toContain('Failed to start bridge:')
  })

  it('falls back to the injected log for errors when errorLog is omitted', async () => {
    const lines: string[] = []
    const code = await runStart({
      configPath: join(tempDir(), 'missing.json'),
      manageSignals: false,
      logger: false,
      log: (line) => lines.push(line),
    })
    expect(code).toBe(1)
    expect(lines.join('\n')).toContain('Cannot load config:')
  })
})

describe('conditional OpenCode and Hermes prompts', () => {
  function detection(version: string, major: number) {
    const [, minorPart = '0', patchPart = '0'] = version.split('.')
    return async () => ({
      ok: true as const,
      version,
      major,
      parsed: {
        major,
        minor: Number(minorPart),
        patch: Number(patchPart),
        prerelease: null,
        raw: version,
      },
    })
  }

  function recordingPrompt() {
    const textMessages: string[] = []
    const passwordMessages: string[] = []
    const textOptions = new Map<string, TextPromptOptions>()
    const prompt = scriptedPrompt({
      text: (options) => {
        textMessages.push(options.message)
        textOptions.set(options.message, options)
        if (options.message === 'OpenCode executable') {
          return 'opencode'
        }
        if (options.message === 'Hermes executable') {
          return 'hermes'
        }
        if (options.message === 'Hermes HTTP base URL') {
          return 'http://127.0.0.1:8080'
        }
        return options.defaultValue ?? ''
      },
      password: (options) => {
        passwordMessages.push(options.message)
        return ''
      },
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
    })
    return { prompt, textMessages, passwordMessages, textOptions }
  }

  it('needsOpenCodeHttp handles explicit and detected preferences', () => {
    expect(needsOpenCodeHttp({ version: 'auto', transport: 'auto' }, {})).toBe(
      true,
    )
    expect(
      needsOpenCodeHttp(
        { version: 'auto', transport: 'auto' },
        { detectedOpenCodeMajor: 2 },
      ),
    ).toBe(false)
    expect(needsOpenCodeHttp({ version: '2' }, {})).toBe(false)
    expect(needsOpenCodeHttp({ transport: 'acp' }, {})).toBe(false)
    expect(needsOpenCodeHttp({ version: '1' }, {})).toBe(true)
    expect(needsOpenCodeHttp({ transport: 'http' }, {})).toBe(true)
  })

  it('skips HTTP prompts for detected OpenCode 2.x', async () => {
    const template = agentTemplateFor('opencode')
    const config = structuredClone(template.defaultConfig) as Record<
      string,
      unknown
    >
    const { prompt, textMessages, passwordMessages } = recordingPrompt()
    const ok = await promptAgentConfiguration(prompt, template, config, {
      detectOpenCodeVersion: detection('2.0.14', 2),
    })
    expect(ok).toBe(true)
    expect(textMessages).toEqual(['OpenCode executable'])
    expect(passwordMessages).toEqual([])
    expect(config).not.toHaveProperty('baseUrl')
    expect(config).not.toHaveProperty('auth')
    expect(prompt.logs.join('\n')).toContain(
      'Detected OpenCode 2.0.14 (ACP over stdio)',
    )
  })

  it('skips HTTP prompts and cleans stale fields for explicit ACP transport', async () => {
    const template = agentTemplateFor('opencode')
    const config = {
      opencodeBinary: 'opencode',
      version: 'auto',
      transport: 'acp',
      baseUrl: 'http://stale.example:4096',
      auth: { username: 'stale' },
    } as Record<string, unknown>
    const { prompt, textMessages, passwordMessages } = recordingPrompt()
    const ok = await promptAgentConfiguration(prompt, template, config, {
      detectOpenCodeVersion: async () => ({
        ok: false,
        code: 'OPENCODE_BINARY_NOT_FOUND',
        reason: 'missing',
      }),
    })
    expect(ok).toBe(true)
    expect(textMessages).toEqual(['OpenCode executable'])
    expect(passwordMessages).toEqual([])
    expect(config).not.toHaveProperty('baseUrl')
    expect(config).not.toHaveProperty('auth')
  })

  it('prompts for HTTP options for detected OpenCode 1.x', async () => {
    const template = agentTemplateFor('opencode')
    const config = structuredClone(template.defaultConfig) as Record<
      string,
      unknown
    >
    const { prompt, textMessages, passwordMessages, textOptions } =
      recordingPrompt()
    const ok = await promptAgentConfiguration(prompt, template, config, {
      detectOpenCodeVersion: detection('1.18.31', 1),
    })
    expect(ok).toBe(true)
    expect(textMessages).toContain('OpenCode 1.x HTTP base URL')
    expect(textMessages).toContain('Optional OpenCode HTTP username')
    expect(passwordMessages).toEqual([
      'Optional OpenCode HTTP password',
      'Optional OpenCode HTTP bearer token',
    ])
    expect(config['baseUrl']).toBe('http://127.0.0.1:4096')
    expect(textOptions.get('OpenCode 1.x HTTP base URL')?.defaultValue).toBe(
      'http://127.0.0.1:4096',
    )
    expect(prompt.logs.join('\n')).toContain(
      'Detected OpenCode 1.18.31 (HTTP server)',
    )
  })

  it('prompts for HTTP options for explicit 1.x or http preferences', async () => {
    for (const overrides of [
      { version: '1' },
      { transport: 'http' },
    ] as const) {
      const template = agentTemplateFor('opencode')
      const config = {
        ...(structuredClone(template.defaultConfig) as Record<string, unknown>),
        ...overrides,
      }
      const { prompt, textMessages, passwordMessages } = recordingPrompt()
      const ok = await promptAgentConfiguration(prompt, template, config, {
        detectOpenCodeVersion: async () => ({
          ok: false,
          code: 'OPENCODE_VERSION_UNKNOWN',
          reason: 'unknown',
        }),
      })
      expect(ok).toBe(true)
      expect(textMessages).toContain('OpenCode 1.x HTTP base URL')
      expect(passwordMessages).toContain('Optional OpenCode HTTP password')
    }
  })

  it('keeps HTTP prompts when the OpenCode binary version is unknown', async () => {
    const template = agentTemplateFor('opencode')
    const config = structuredClone(template.defaultConfig) as Record<
      string,
      unknown
    >
    const { prompt, textMessages, passwordMessages } = recordingPrompt()
    const ok = await promptAgentConfiguration(prompt, template, config, {
      detectOpenCodeVersion: async () => ({
        ok: false,
        code: 'OPENCODE_VERSION_UNKNOWN',
        reason: 'unknown',
      }),
    })
    expect(ok).toBe(true)
    expect(textMessages).toContain('OpenCode 1.x HTTP base URL')
    expect(textMessages).toContain('Optional OpenCode HTTP username')
    expect(passwordMessages).toEqual([
      'Optional OpenCode HTTP password',
      'Optional OpenCode HTTP bearer token',
    ])
    expect(config['baseUrl']).toBe('http://127.0.0.1:4096')
  })

  it('prompts for Hermes HTTP base URL only when transport is http', async () => {
    const template = agentTemplateFor('hermes')
    const acpConfig = {
      hermesBinary: 'hermes',
      transport: 'acp',
      http: { baseUrl: 'http://stale.example' },
    } as Record<string, unknown>
    const acpPrompt = recordingPrompt()
    expect(
      await promptAgentConfiguration(acpPrompt.prompt, template, acpConfig),
    ).toBe(true)
    expect(acpPrompt.textMessages).not.toContain('Hermes HTTP base URL')
    expect(acpConfig).not.toHaveProperty('http')

    const httpConfig = {
      hermesBinary: 'hermes',
      transport: 'http',
    } as Record<string, unknown>
    const httpPrompt = recordingPrompt()
    expect(
      await promptAgentConfiguration(httpPrompt.prompt, template, httpConfig),
    ).toBe(true)
    expect(httpPrompt.textMessages).toContain('Hermes HTTP base URL')
    expect(httpConfig['http']).toMatchObject({
      baseUrl: 'http://127.0.0.1:8080',
    })
  })

  it('accepts non-interactive opencode setup without a template baseUrl', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    const code = await runSetup({
      configPath,
      agent: ['opencode'],
      locale: ['en-US'],
      applicationId: 'amzn1.ask.skill.test',
      userId: ['amzn1.ask.account.test'],
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const config = readConfig(configPath) as {
      agents: { opencode: { driverConfig: Record<string, unknown> } }
    }
    expect(config.agents.opencode.driverConfig).toMatchObject({
      opencodeBinary: 'opencode',
      version: 'auto',
      transport: 'auto',
    })
    expect(config.agents.opencode.driverConfig).not.toHaveProperty('baseUrl')
  })
})

describe('setup text prompt placeholders and defaults', () => {
  it('sends visible placeholders and accepts empty Enter on defaults', async () => {
    const dir = tempDir()
    const workspaceDir = join(dir, 'my-repo')
    mkdirSync(workspaceDir)
    const textOptions = new Map<string, TextPromptOptions>()
    const validationResults = new Map<string, string | Error | undefined>()
    const prompt = scriptedPrompt({
      text: (options) => {
        textOptions.set(options.message, options)
        if (options.message === 'CLI executable') {
          return process.execPath
        }
        if (options.message.startsWith('Argument template')) {
          return JSON.stringify([
            '-e',
            'console.log(process.argv[1])',
            '{{prompt}}',
          ])
        }
        if (options.message === 'Invocation name for en-US') {
          validationResults.set(options.message, options.validate?.(''))
          return options.defaultValue ?? ''
        }
        if (options.message.startsWith('Public HTTPS endpoint')) {
          validationResults.set(options.message, options.validate?.(''))
          return options.defaultValue ?? 'https://voice.example.test/alexa'
        }
        if (options.message === 'Workspace directory') {
          validationResults.set(
            options.message,
            options.validate?.(workspaceDir),
          )
          return workspaceDir
        }
        if (options.message === 'Workspace id') {
          validationResults.set(options.message, options.validate?.(''))
          return options.defaultValue ?? ''
        }
        if (options.message === 'Workspace display name') {
          return options.defaultValue ?? 'Repo'
        }
        if (options.message === 'Workspace aliases (comma-separated)') {
          return ''
        }
        if (options.message === 'Alexa Skill ID (applicationId)') {
          return options.defaultValue ?? 'amzn1.ask.skill.test'
        }
        if (options.message === 'Allowed Alexa user IDs (comma-separated)') {
          return options.defaultValue ?? 'amzn1.ask.account.test'
        }
        return options.defaultValue ?? null
      },
      confirm: (options) => {
        if (
          options.message === 'Add a workspace?' ||
          options.message ===
            'Do you already know your Alexa Skill ID and user ID?'
        ) {
          return true
        }
        if (options.message === 'Add another workspace?') {
          return false
        }
        return options.initialValue ?? false
      },
      select: (options) => {
        if (options.message === 'Default Alexa locale') {
          return 'en-US' as never
        }
        if (options.message === 'Output mode') {
          return 'text' as never
        }
        if (options.message === 'Default agent') {
          return 'generic-cli' as never
        }
        if (options.message === 'Default security mode') {
          return 'read-only' as never
        }
        if (options.message === 'Default workspace') {
          return options.initialValue ?? options.options[0]?.value ?? null
        }
        return options.initialValue ?? options.options[0]?.value ?? null
      },
      multiselect: (options) => {
        if (options.message === 'Alexa locales to enable') {
          return ['en-US'] as never
        }
        if (options.message === 'Agent drivers to enable') {
          return ['generic-cli'] as never
        }
        return options.options.map((option) => option.value)
      },
    })
    const result = await runSetupPromptJourney({
      prompt,
      draft: {},
      configPath: join(dir, 'config.json'),
      existingConfig: false,
      detectedAgents: new Set(),
      allowedUserIds: [],
      tunnelDetector: async () => ({
        kind: 'none',
        suggestedSslCertificateType: 'Wildcard',
        cloudflareFallbackCommand:
          'cloudflared tunnel --url http://127.0.0.1:3456',
        tailscaleFallbackCommand: 'tailscale funnel 3456',
        tailscaleInstalled: false,
      }),
    })
    expect(result.cancelled).toBe(false)
    expect(result.selectedSections).toContain('Echo')
    expect(prompt.notes.join('\n')).toContain(
      'Invocation names use 2–6 lowercase words',
    )

    const placeholder = (message: string): string | undefined =>
      textOptions.get(message)?.placeholder
    expect(placeholder('Invocation name for en-US')).toBeTruthy()
    expect(
      placeholder(
        'Public HTTPS endpoint ending in /alexa (leave blank if not known yet)',
      ),
    ).toBe('https://your-host.example/alexa')
    expect(placeholder('Workspace directory')).toBe('~/projects/my-app')
    expect(placeholder('Workspace id')).toBeTruthy()
    expect(placeholder('Workspace display name')).toBeTruthy()
    expect(placeholder('Workspace aliases (comma-separated)')).toBe(
      'backend, api',
    )
    expect(placeholder('Alexa Skill ID (applicationId)')).toBe(
      'amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    )
    expect(placeholder('Allowed Alexa user IDs (comma-separated)')).toBe(
      'amzn1.ask.account.XXXX',
    )
    expect(placeholder('CLI executable')).toBeTruthy()
    expect(
      textOptions.get('Argument template as a JSON array containing {{prompt}}')
        ?.placeholder,
    ).toBeTruthy()
    expect(validationResults.get('Invocation name for en-US')).toBeUndefined()
    expect(
      validationResults.get(
        'Public HTTPS endpoint ending in /alexa (leave blank if not known yet)',
      ),
    ).toBeUndefined()
    expect(validationResults.get('Workspace id')).toBeUndefined()
  })

  it('forwards defaultValue as placeholder and validates the default on empty Enter', async () => {
    const textMock = vi.fn().mockResolvedValue('ok')
    const validate = vi.fn(() => undefined)
    const adapter = createClackPromptAdapter({
      loadClack: () =>
        ({
          updateSettings: () => undefined,
          isCancel: () => false,
          text: textMock,
        }) as unknown as ClackPromptModule,
    })
    const result = await adapter.text({
      message: 'Prompt',
      defaultValue: 'fallback-value',
      validate,
    })
    expect(result).toBe('ok')
    const call = textMock.mock.calls[0]?.[0]
    expect(call?.placeholder).toBe('fallback-value')
    expect(call?.defaultValue).toBe('fallback-value')
    const validateFn = call?.validate as
      ((value: string | undefined) => unknown) | undefined
    validateFn?.('')
    expect(validate).toHaveBeenCalledWith('fallback-value')
    validateFn?.(undefined)
    expect(validate).toHaveBeenCalledTimes(2)

    textMock.mockClear()
    await adapter.text({
      message: 'Prompt',
      defaultValue: '',
      placeholder: 'explicit',
    })
    const second = textMock.mock.calls[0]?.[0]
    expect(second?.placeholder).toBe('explicit')
  })

  it('prefers the active current value over a field hint as placeholder', async () => {
    const template = agentTemplateFor('claude-code')
    const textOptions = new Map<string, TextPromptOptions>()
    const prompt = scriptedPrompt({
      text: (options) => {
        textOptions.set(options.message, options)
        return options.defaultValue ?? ''
      },
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
    })
    const config = {
      command: 'claude',
      model: 'sonnet',
      autoPermissionMode: 'bypassPermissions',
    }
    expect(await promptAgentConfiguration(prompt, template, config)).toBe(true)
    expect(textOptions.get('Optional Claude model')?.placeholder).toBe('sonnet')

    const freshOptions = new Map<string, TextPromptOptions>()
    const freshPrompt = scriptedPrompt({
      text: (options) => {
        freshOptions.set(options.message, options)
        return options.defaultValue ?? ''
      },
      select: (options) =>
        options.initialValue ?? options.options[0]?.value ?? null,
    })
    expect(
      await promptAgentConfiguration(freshPrompt, template, {
        command: 'claude',
        autoPermissionMode: 'bypassPermissions',
      }),
    ).toBe(true)
    expect(freshOptions.get('Optional Claude model')?.placeholder).toBe(
      'Leave blank to use the CLI default.',
    )
  })
})

describe('config transactions', () => {
  it('detects a SHA-256 conflict without overwriting the newer file', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const store = new ConfigStore({ configPath })
    const loaded = store.load()
    writeFileSync(configPath, `${JSON.stringify({ version: 1 }, null, 2)}\n`)
    const newer = readFileSync(configPath, 'utf8')
    const plan = buildTransactionPlan({
      configPath,
      configText: `${loaded.rawText}`,
      configBeforeSha256: loaded.sha256,
    })
    expect(() => applyTransaction(plan)).toThrow(/changed while the plan/i)
    expect(readFileSync(configPath, 'utf8')).toBe(newer)
  })

  it('creates backups and 0600 config files', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const envelope = parseJson(capture.out) as { backupPaths: string[] }
    expect(envelope.backupPaths.length).toBeGreaterThan(0)
    const backup = envelope.backupPaths.find((path) =>
      path.includes('config.json.backup-'),
    )
    expect(backup).toBeDefined()
    expect(readFileSync(backup!, 'utf8')).toContain('"applicationId"')
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }
  })

  it('rolls back config and package when generated JSON fails verification', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const before = readFileSync(configPath, 'utf8')
    const store = new ConfigStore({ configPath })
    const loaded = store.load()
    const packagePath = join(dir, 'skill-package')
    const plan = buildTransactionPlan({
      configPath,
      configText: `${JSON.stringify({ ...loaded.raw, version: 1, defaults: {} }, null, 2)}\n`,
      configBeforeSha256: loaded.sha256,
      skillPackagePath: packagePath,
      skillPackageFiles: new Map([['skill.json', '{not-json']]),
    })
    expect(() => applyTransaction(plan)).toThrow(/skill\.json|skill package/i)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(existsSync(packagePath)).toBe(false)
  })

  it('refuses dangling symlinks for config, setup state and skill-package', () => {
    const dir = tempDir()
    const configLink = join(dir, 'config.json')
    const target = join(dir, 'does-not-exist.json')
    try {
      symlinkSync(target, configLink)
    } catch {
      return
    }
    const store = new ConfigStore({ configPath: configLink })
    expectConfigCode(() => store.load(), 'CONFIG_SYMLINK_REFUSED')

    const setupLink = join(dir, 'setup.json')
    symlinkSync(join(dir, 'missing-setup.json'), setupLink)
    expectConfigCode(
      () => loadSetupState(setupLink),
      'SETUP_STATE_SYMLINK_REFUSED',
    )

    const realConfig = writeCliConfig(dir)
    const packageLink = join(dir, 'skill-package')
    symlinkSync(join(dir, 'missing-package'), packageLink)
    const plan = buildTransactionPlan({
      configPath: realConfig,
      skillPackagePath: packageLink,
      skillPackageFiles: new Map([['skill.json', '{}\n']]),
    })
    expectConfigCode(
      () => applyTransaction(plan),
      'SKILL_PACKAGE_SYMLINK_REFUSED',
    )
  })

  it('validates a parsed config after mutation', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const config = readConfig(configPath)
    expect(() => parseConfig(config)).not.toThrow()
    expect(() => BridgeConfigSchema.parse({ ...config, version: 2 })).toThrow()
  })

  it('removes setup.json backups on finalize while preserving config backups', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const configBefore = readFileSync(configPath, 'utf8')
    const setupStatePath = join(dir, 'setup.json')
    const state = makeSetupState({
      stage: 'local_ready',
      draft: { version: 1 },
      allowedUserIds: [],
    })
    applyTransaction(
      buildTransactionPlan({
        configPath,
        setupStatePath,
        setupStateText: serializeSetupState(state),
      }),
    )
    applyTransaction(
      buildTransactionPlan({
        configPath,
        setupStatePath,
        setupStateText: serializeSetupState({
          ...state,
          stage: 'console_ready',
        }),
      }),
    )
    expect(readFileSync(setupStatePath, 'utf8')).toContain('console_ready')
    expect(existsSync(setupStatePath)).toBe(true)
    expect(
      readdirSync(dir).some((entry) => entry.startsWith('setup.json.backup-')),
    ).toBe(true)

    const store = new ConfigStore({ configPath })
    const loaded = store.load()
    const updated = readConfig(configPath)
    applyTransaction(
      buildTransactionPlan({
        configPath,
        configText: `${JSON.stringify({ ...updated, server: { host: '127.0.0.1', port: 3999 } }, null, 2)}\n`,
        configBeforeSha256: loaded.sha256,
        setupStatePath,
        setupStateText: null,
      }),
    )

    expect(existsSync(setupStatePath)).toBe(false)
    expect(
      readdirSync(dir).filter((entry) =>
        entry.startsWith('setup.json.backup-'),
      ),
    ).toEqual([])
    const configBackups = readdirSync(dir).filter((entry) =>
      entry.startsWith('config.json.backup-'),
    )
    expect(configBackups.length).toBeGreaterThan(0)
    expect(readFileSync(join(dir, configBackups[0]!), 'utf8')).toBe(
      configBefore,
    )
    expect(
      (readConfig(configPath) as { server: { port: number } }).server.port,
    ).toBe(3999)
  })

  it('cleans up draft package backups and restores the previous package on failure', () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const setupStatePath = join(dir, 'setup.json')
    const packagePath = join(dir, 'skill-package')
    const initialDraft = { version: 1 }
    const initial = applyTransaction(
      buildTransactionPlan({
        configPath,
        setupStatePath,
        setupStateText: serializeSetupState(
          makeSetupState({
            stage: 'local_ready',
            draft: initialDraft,
            allowedUserIds: [],
          }),
        ),
        skillPackagePath: packagePath,
        skillPackageFiles: projectPackage(rawSettings(initialDraft)),
      }),
    )
    expect(initial.backupPaths).toEqual([])
    expect(
      readdirSync(dir).filter((entry) =>
        entry.startsWith('skill-package.backup-'),
      ),
    ).toEqual([])

    const updatedDraft = {
      version: 1,
      alexa: { defaultLocale: 'es-ES', enabledLocales: ['es-ES', 'en-US'] },
    }
    const updated = applyTransaction(
      buildTransactionPlan({
        configPath,
        setupStatePath,
        setupStateText: serializeSetupState(
          makeSetupState({
            stage: 'local_ready',
            draft: updatedDraft,
            allowedUserIds: [],
          }),
        ),
        skillPackagePath: packagePath,
        skillPackageFiles: projectPackage(rawSettings(updatedDraft)),
      }),
    )
    expect(
      updated.backupPaths.some((path) =>
        path.includes('skill-package.backup-'),
      ),
    ).toBe(false)
    expect(
      readdirSync(dir).filter((entry) =>
        entry.startsWith('skill-package.backup-'),
      ),
    ).toEqual([])
    const beforeSkillJson = readFileSync(
      join(packagePath, 'skill.json'),
      'utf8',
    )
    const beforeModel = readFileSync(
      join(packagePath, 'interactionModels', 'custom', 'es-ES.json'),
      'utf8',
    )
    expect(() =>
      applyTransaction(
        buildTransactionPlan({
          configPath,
          setupStatePath,
          setupStateText: '{not-json',
          skillPackagePath: packagePath,
          skillPackageFiles: projectPackage(rawSettings(initialDraft)),
        }),
      ),
    ).toThrow(/setup state/i)
    expect(readFileSync(join(packagePath, 'skill.json'), 'utf8')).toBe(
      beforeSkillJson,
    )
    expect(
      readFileSync(
        join(packagePath, 'interactionModels', 'custom', 'es-ES.json'),
        'utf8',
      ),
    ).toBe(beforeModel)
    expect(
      readdirSync(dir).filter((entry) =>
        entry.startsWith('skill-package.backup-'),
      ),
    ).toEqual([])
    expect(existsSync(configPath)).toBe(false)
  })
})
