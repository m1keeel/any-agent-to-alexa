import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { resolveConfigPath } from '@any-agent-alexa/core'
import { main } from '../src/index.js'
import { runSetupStatus } from '../src/commands/setup-status.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import { runSetupPair } from '../src/commands/setup-pair.js'
import { runLocalesEnable } from '../src/commands/locales.js'
import { runInvocationSet } from '../src/commands/invocation.js'
import { runSkillConfigure } from '../src/commands/skill.js'
import { runSecurityUsersAdd } from '../src/commands/security.js'
import { runSetup } from '../src/commands/setup.js'
import {
  formatAataCommand,
  isDefaultConfigPath,
  shellQuoteIfNeeded,
} from '../src/commands/common.js'
import { finalStartInstructions } from '../src/setup/next-steps.js'
import type { TunnelSuggestion } from '../src/setup/tunnel.js'
import {
  loadSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import {
  captureIo,
  freePort,
  scriptedPrompt,
  tempDir,
  writeCliConfig,
} from './helpers.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

const tunnelSuggestion: TunnelSuggestion = {
  kind: 'tailscale',
  suggestedEndpointUrl: 'https://host.ts.net/alexa',
  suggestedSslCertificateType: 'Trusted',
  funnelActive: false,
  startCommand: 'tailscale funnel 3456',
  cloudflareFallbackCommand: 'cloudflared tunnel --url http://127.0.0.1:3456',
}

function statusOptions(
  configPath: string,
  io: ReturnType<typeof captureIo>['io'],
  overrides: Record<string, unknown> = {},
) {
  return {
    configPath,
    json: true,
    io,
    interactive: false,
    env: {} as NodeJS.ProcessEnv,
    detectAgents: () => ['claude-code', 'codex'],
    detectTunnel: async () => tunnelSuggestion,
    isAvailable: (binary: string) => binary === 'ask',
    ...overrides,
  }
}

async function runMainJson(args: string[]): Promise<{
  code: number
  payload: Record<string, unknown>
  stdout: string
  stderr: string
}> {
  const out: string[] = []
  const err: string[] = []
  const outSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk))
      return true
    })
  const errSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk))
      return true
    })
  const previousExitCode = process.exitCode
  try {
    const code = await main(['node', 'aata', ...args])
    const stdout = out.join('')
    return {
      code,
      payload: JSON.parse(stdout) as Record<string, unknown>,
      stdout,
      stderr: err.join(''),
    }
  } finally {
    process.exitCode = previousExitCode
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('onboarding command formatting', () => {
  it('omits --config for the default path and quotes custom paths', () => {
    expect(isDefaultConfigPath(resolveConfigPath())).toBe(true)
    expect(formatAataCommand('start')).toBe('aata start')
    expect(formatAataCommand('start', resolveConfigPath())).toBe('aata start')
    expect(
      formatAataCommand('setup status --json', '/tmp/custom/config.json'),
    ).toBe('aata --config /tmp/custom/config.json setup status --json')
    expect(formatAataCommand('start', '/tmp/custom dir/config.json')).toBe(
      "aata --config '/tmp/custom dir/config.json' start",
    )
    expect(shellQuoteIfNeeded("/tmp/it's/config.json")).toBe(
      "'/tmp/it'\\''s/config.json'",
    )
  })
})

describe('aata setup status', () => {
  it('reports unconfigured state with detected agents, tunnel, and tools', async () => {
    const dir = tempDir()
    const capture = captureIo()
    const code = await runSetupStatus(
      statusOptions(join(dir, 'config.json'), capture.io),
    )
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      data: {
        state: string
        paths: {
          configPath: string
          setupStatePath: string
          skillPackagePath: string
        }
        runtime: {
          ok: boolean
          runtime: 'node' | 'bun'
          nodeVersion: string
          bunVersion?: string
          standalone: boolean
          hasSqlite: boolean
        }
        detectedAgents: string[]
        tunnel: TunnelSuggestion
        tools: { askCliAvailable: boolean; alexacliAvailable: boolean }
        summary: unknown
      }
    }
    expect(payload.status).toBe('ready')
    expect(payload.data.state).toBe('unconfigured')
    expect(payload.data.paths.configPath).toBe(join(dir, 'config.json'))
    expect(payload.data.paths.setupStatePath).toBe(join(dir, 'setup.json'))
    expect(payload.data.runtime.nodeVersion).toBe(process.versions.node)
    expect(payload.data.runtime.runtime).toBe('node')
    expect(payload.data.runtime).not.toHaveProperty('bunVersion')
    expect(payload.data.runtime.standalone).toBe(false)
    expect(payload.data.runtime.hasSqlite).toBe(true)
    expect(payload.data.runtime.ok).toBe(true)
    expect(payload.data.detectedAgents).toEqual(['claude-code', 'codex'])
    expect(payload.data.tunnel).toEqual(tunnelSuggestion)
    expect(payload.data.tools).toEqual({
      askCliAvailable: true,
      alexacliAvailable: false,
    })
    expect(payload.data.summary).toBeNull()
  })

  it('prints Runtime and Tunnel lines in human output', async () => {
    const dir = tempDir()
    const capture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(join(dir, 'config.json'), capture.io, {
          json: false,
          detectTunnel: async () => ({
            kind: 'none',
            suggestedSslCertificateType: 'Wildcard',
            cloudflareFallbackCommand:
              'cloudflared tunnel --url http://127.0.0.1:3456',
            tailscaleFallbackCommand: 'tailscale funnel 3456',
            tailscaleInstalled: true,
            tailscaleState: 'Stopped',
          }),
        }),
      ),
    ).toBe(0)
    const text = capture.out.join('\n')
    expect(text).toContain(`Runtime: Node.js ${process.versions.node}`)
    expect(text).toContain('node:sqlite')
    expect(text).toContain('Tunnel: none (tailscale: Stopped)')
  })

  it('reports Bun standalone runtime and an active Tailscale tunnel', async () => {
    const dir = tempDir()
    const inspectRuntime = async () => ({
      ok: true,
      runtime: 'bun' as const,
      nodeVersion: '22.13.0',
      bunVersion: '1.5.0',
      standalone: true,
      hasSqlite: true,
      detail: 'Bun 1.5.0 (standalone binary) with node:sqlite',
    })
    const detectTunnel = async () => ({
      ...tunnelSuggestion,
      funnelActive: true,
    })
    const capture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(join(dir, 'config.json'), capture.io, {
          inspectRuntime,
          detectTunnel,
        }),
      ),
    ).toBe(0)
    const payload = parseJson(capture.out) as {
      data: {
        runtime: {
          ok: boolean
          runtime: string
          nodeVersion: string
          bunVersion?: string
          standalone: boolean
          hasSqlite: boolean
        }
        tunnel: TunnelSuggestion
      }
    }
    expect(payload.data.runtime).toEqual({
      ok: true,
      runtime: 'bun',
      nodeVersion: '22.13.0',
      bunVersion: '1.5.0',
      standalone: true,
      hasSqlite: true,
    })
    expect(payload.data.tunnel).toMatchObject({
      kind: 'tailscale',
      funnelActive: true,
      suggestedEndpointUrl: 'https://host.ts.net/alexa',
    })

    const human = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(join(dir, 'config.json'), human.io, {
          json: false,
          inspectRuntime,
          detectTunnel,
        }),
      ),
    ).toBe(0)
    const text = human.out.join('\n')
    expect(text).toContain(
      'Runtime: Bun 1.5.0 AOT standalone binary with node:sqlite',
    )
    expect(text).toContain(
      'Tunnel: tailscale (https://host.ts.net/alexa, funnel active)',
    )
  })

  it('reports local_ready, console_ready, and ready summaries', async () => {
    const readyDir = tempDir()
    const readyConfig = writeCliConfig(readyDir, { serverPort: 4567 })
    let observedPort = 0
    const readyCapture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(readyConfig, readyCapture.io, {
          detectTunnel: async (port: number) => {
            observedPort = port
            return tunnelSuggestion
          },
        }),
      ),
    ).toBe(0)
    expect(observedPort).toBe(4567)
    const readyPayload = parseJson(readyCapture.out) as {
      data: {
        state: string
        summary: {
          enabledLocales: string[]
          defaultLocale: string
          agents: Array<{ id: string; driver: string; enabled: boolean }>
          defaultSecurityMode: string
          hasPin: boolean
          hasEndpointUrl: boolean
          endpointUrl: string | null
          sslCertificateType: string
          hasApplicationId: boolean
          allowedUserCount: number
          echoEnabled: boolean
          skillPackageExists: boolean
        }
      }
      nextSteps: string[]
    }
    expect(readyPayload.data.state).toBe('ready')
    expect(readyPayload.data.summary).toMatchObject({
      enabledLocales: ['en-US'],
      defaultLocale: 'en-US',
      agents: [{ id: 'claude', driver: 'generic-cli', enabled: true }],
      hasPin: false,
      hasEndpointUrl: false,
      endpointUrl: null,
      sslCertificateType: 'Wildcard',
      hasApplicationId: true,
      allowedUserCount: 1,
      echoEnabled: false,
      skillPackageExists: false,
    })
    const readyNext = readyPayload.nextSteps.join('\n')
    expect(readyNext).toContain(`aata --config ${readyConfig} doctor --json`)
    expect(readyNext).toContain(`aata --config ${readyConfig} start`)

    const draftDir = tempDir()
    const draftConfig = join(draftDir, 'config.json')
    expect(
      await runSetupInit({
        configPath: draftConfig,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const localCapture = captureIo()
    expect(
      await runSetupStatus(statusOptions(draftConfig, localCapture.io)),
    ).toBe(0)
    const localPayload = parseJson(localCapture.out) as {
      data: {
        state: string
        summary: {
          hasApplicationId: boolean
          allowedUserCount: number
          skillPackageExists: boolean
        }
      }
      nextSteps: string[]
    }
    expect(localPayload.data.state).toBe('local_ready')
    expect(localPayload.data.summary).toMatchObject({
      hasApplicationId: false,
      allowedUserCount: 0,
      skillPackageExists: true,
    })
    const localNext = localPayload.nextSteps.join('\n')
    expect(localNext).toContain(`aata --config ${draftConfig} skill deploy`)
    expect(localNext).toContain(
      `aata --config ${draftConfig} skill configure --skill-id <id>`,
    )
    expect(localNext).toContain(
      `aata --config ${draftConfig} setup pair --timeout 180 --json`,
    )

    expect(
      await runSkillConfigure({
        configPath: draftConfig,
        skillId: 'amzn1.ask.skill.status',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const consoleCapture = captureIo()
    expect(
      await runSetupStatus(statusOptions(draftConfig, consoleCapture.io)),
    ).toBe(0)
    const consolePayload = parseJson(consoleCapture.out) as {
      data: {
        state: string
        summary: { hasApplicationId: boolean }
      }
      nextSteps: string[]
    }
    expect(consolePayload.data.state).toBe('console_ready')
    expect(consolePayload.data.summary.hasApplicationId).toBe(true)
    const consoleNext = consolePayload.nextSteps.join('\n')
    expect(consoleNext).toContain(
      `aata --config ${draftConfig} setup pair --timeout 180 --json`,
    )
    expect(consoleNext).toContain(
      `aata --config ${draftConfig} setup --resume --user-id <id> --yes --json`,
    )
  })

  it('suppresses the expose hint when Funnel is active and explains stopped Tailscale', async () => {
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

    const activeCapture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(configPath, activeCapture.io, {
          detectTunnel: async () => ({
            ...tunnelSuggestion,
            suggestedEndpointUrl: 'https://host.ts.net/alexa',
            funnelActive: true,
          }),
        }),
      ),
    ).toBe(0)
    const activePayload = parseJson(activeCapture.out) as {
      data: { state: string }
      nextSteps: string[]
    }
    expect(activePayload.data.state).toBe('local_ready')
    const activeNext = activePayload.nextSteps.join('\n')
    expect(activeNext).toContain('Tailscale Funnel is already active')
    expect(activeNext).not.toContain('tailscale funnel')
    expect(activeNext).not.toContain('cloudflared')

    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.console',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const consoleCapture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(configPath, consoleCapture.io, {
          detectTunnel: async () => ({
            ...tunnelSuggestion,
            suggestedEndpointUrl: 'https://host.ts.net/alexa',
            funnelActive: true,
          }),
        }),
      ),
    ).toBe(0)
    const consolePayload = parseJson(consoleCapture.out) as {
      data: { state: string }
      nextSteps: string[]
    }
    expect(consolePayload.data.state).toBe('console_ready')
    const consoleNext = consolePayload.nextSteps.join('\n')
    expect(consoleNext).toContain('Tailscale Funnel is already active')
    expect(consoleNext).not.toContain('tailscale funnel')
    expect(consoleNext).not.toContain('cloudflared')

    const stoppedCapture = captureIo()
    expect(
      await runSetupStatus(
        statusOptions(configPath, stoppedCapture.io, {
          detectTunnel: async () => ({
            kind: 'none',
            suggestedSslCertificateType: 'Wildcard',
            cloudflareFallbackCommand:
              'cloudflared tunnel --url http://127.0.0.1:3456',
            tailscaleFallbackCommand: 'tailscale funnel 3456',
            tailscaleInstalled: true,
            tailscaleState: 'Stopped',
          }),
        }),
      ),
    ).toBe(0)
    const stoppedPayload = parseJson(stoppedCapture.out) as {
      nextSteps: string[]
    }
    const stoppedNext = stoppedPayload.nextSteps.join('\n')
    expect(stoppedNext).toContain('Tailscale is installed (Stopped)')
    expect(stoppedNext).toContain('tailscale funnel 3456')
    expect(stoppedNext).toContain(
      'cloudflared tunnel --url http://127.0.0.1:3456',
    )
  })

  it('reports invalid_config with exit code 0 and an error summary', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, '{not json')
    const capture = captureIo()
    const code = await runSetupStatus(statusOptions(configPath, capture.io))
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      data: {
        state: string
        summary: unknown
        error: { code: string; message: string }
      }
    }
    expect(payload.status).toBe('ready')
    expect(payload.data.state).toBe('invalid_config')
    expect(payload.data.summary).toBeNull()
    expect(payload.data.error.code).toBe('CONFIG_INVALID_JSON')
    const statusPayload = payload as unknown as { nextSteps: string[] }
    expect(statusPayload.nextSteps.join('\n')).toContain(configPath)
  })

  it('reports pairing state from setup.json', async () => {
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
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.pairing',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state).not.toBeNull()
    const pairingState = { ...state!, stage: 'pairing' as const }
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(pairingState))
    const capture = captureIo()
    const code = await runSetupStatus(statusOptions(configPath, capture.io))
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: { state: string }
      nextSteps: string[]
    }
    expect(payload.data.state).toBe('pairing')
    const pairingNext = payload.nextSteps.join('\n')
    expect(pairingNext).toContain(
      `aata --config ${configPath} setup pair --timeout 180 --json`,
    )
    expect(pairingNext).toContain(
      `aata --config ${configPath} setup --resume --user-id <id> --yes --json`,
    )
  })

  it('points invalid setup.json guidance at setup.json and suggests --force', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const setupPath = join(dir, 'setup.json')
    writeFileSync(setupPath, '{not json')
    const malformedCapture = captureIo()
    const malformedCode = await runSetupStatus(
      statusOptions(configPath, malformedCapture.io),
    )
    expect(malformedCode).toBe(0)
    const malformed = parseJson(malformedCapture.out) as {
      data: { state: string; error: { code: string } }
      nextSteps: string[]
    }
    expect(malformed.data.state).toBe('invalid_config')
    expect(malformed.data.error.code).toBe('SETUP_STATE_INVALID')
    const malformedNext = malformed.nextSteps.join('\n')
    expect(malformedNext).toContain(
      `Fix the invalid setup draft at ${setupPath}.`,
    )
    expect(malformedNext).not.toContain(
      `Fix the invalid configuration at ${configPath}.`,
    )
    expect(malformedNext).toContain(
      `aata --config ${configPath} setup init --force --agent <driver> --locale <locale> --yes --json`,
    )

    writeFileSync(
      setupPath,
      `${JSON.stringify(
        {
          version: 1,
          stage: 'local_ready',
          draft: {
            outbound: {
              alexa: { enabled: true, mode: 'speak' },
            },
          },
          allowedUserIds: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        null,
        2,
      )}\n`,
    )
    const invalidCapture = captureIo()
    const invalidCode = await runSetupStatus(
      statusOptions(configPath, invalidCapture.io),
    )
    expect(invalidCode).toBe(0)
    const invalid = parseJson(invalidCapture.out) as {
      data: { state: string; error: { code: string } }
      nextSteps: string[]
    }
    expect(invalid.data.state).toBe('invalid_config')
    expect(invalid.data.error.code).toBe('CONFIG_VALIDATION_FAILED')
    const invalidNext = invalid.nextSteps.join('\n')
    expect(invalidNext).toContain(
      `Fix the invalid setup draft at ${setupPath}.`,
    )
    expect(invalidNext).toContain(
      `aata --config ${configPath} setup init --force --agent <driver> --locale <locale> --yes --json`,
    )
  })
})

describe('aata setup init', () => {
  it('normalizes a trailing-slash endpoint URL and prints a notice', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        endpointUrl: 'https://example.com/alexa/',
        yes: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(capture.out.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.draft).toMatchObject({
      alexa: { endpointUrl: 'https://example.com/alexa' },
    })
  })

  it('rejects loopback endpoint URLs with ENDPOINT_INVALID', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        endpointUrl: 'https://localhost/alexa',
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'ENDPOINT_INVALID' },
    })
  })

  it('requires explicit agent and locale scope', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const missingAll = captureIo()
    expect(
      await runSetupInit({
        configPath,
        yes: true,
        json: true,
        io: missingAll.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missingAll.out)).toMatchObject({
      error: { code: 'SETUP_SCOPE_REQUIRED' },
    })

    const missingLocale = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        yes: true,
        json: true,
        io: missingLocale.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missingLocale.out)).toMatchObject({
      error: { code: 'SETUP_SCOPE_REQUIRED' },
    })

    const missingAgent = captureIo()
    expect(
      await runSetupInit({
        configPath,
        defaultLocale: 'es-ES',
        yes: true,
        json: true,
        io: missingAgent.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(missingAgent.out)).toMatchObject({
      error: { code: 'SETUP_SCOPE_REQUIRED' },
    })
  })

  it('refuses to overwrite config.json even with --force', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const before = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        force: true,
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(capture.out)).toMatchObject({
      error: { code: 'CONFIG_ALREADY_EXISTS' },
    })
    expect(readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('refuses existing setup.json unless --force, and --force backs it up', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const first = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: first.io,
        interactive: false,
      }),
    ).toBe(0)
    const existsCapture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['codex'],
        locale: ['es-ES'],
        yes: true,
        json: true,
        io: existsCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(existsCapture.out)).toMatchObject({
      error: { code: 'SETUP_STATE_EXISTS' },
    })

    const forceCapture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['codex'],
        locale: ['es-ES'],
        force: true,
        yes: true,
        json: true,
        io: forceCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const forcePayload = parseJson(forceCapture.out) as {
      status: string
      backupPaths?: string[]
      data: {
        stage: string
        enabledLocales: string[]
        agents: string[]
        skillPackagePath: string
      }
      nextSteps: string[]
    }
    expect(forcePayload.status).toBe('ready')
    expect(forcePayload.backupPaths?.length).toBeGreaterThan(0)
    expect(forcePayload.data).toMatchObject({
      stage: 'local_ready',
      enabledLocales: ['es-ES'],
      agents: ['codex'],
      skillPackagePath: join(dir, 'skill-package'),
    })
    expect(forcePayload.nextSteps.join('\n')).toContain('setup.json')
    const setup = loadSetupState(join(dir, 'setup.json'))
    expect(setup?.stage).toBe('local_ready')
    expect(setup?.draft).toMatchObject({
      alexa: { enabledLocales: ['es-ES'], defaultLocale: 'es-ES' },
    })
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(true)
  })

  it('propagates quoted --config paths in onboarding nextSteps', async () => {
    const parent = tempDir()
    const configPath = join(parent, 'my config', 'config.json')
    const capture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const nextSteps = payload.nextSteps.join('\n')
    expect(nextSteps).toContain(`aata --config '${configPath}' skill deploy`)
    expect(nextSteps).toContain(`"aata --config '${configPath}' skill deploy"`)
    expect(nextSteps).toContain(
      `aata --config '${configPath}' skill configure --endpoint-url <url> --ssl-cert <type>`,
    )
    expect(nextSteps).toContain(
      `aata --config '${configPath}' setup pair --timeout 180 --json`,
    )
    expect(nextSteps).toContain(
      `aata --config '${configPath}' setup --resume --user-id <id> --yes --json`,
    )
    expect(nextSteps).not.toContain("'aata --config")
  })

  it('propagates custom config paths with double-quoted hints into locale and invocation reminders', async () => {
    const dir = tempDir()
    const spacedDir = join(dir, 'my config')
    mkdirSync(spacedDir, { recursive: true })
    const configPath = writeCliConfig(spacedDir)
    const localeCapture = captureIo()
    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: localeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const localeNext = (
      parseJson(localeCapture.out) as { nextSteps: string[] }
    ).nextSteps.join('\n')
    expect(localeNext).toContain(`"aata --config '${configPath}' skill deploy"`)
    expect(localeNext).toContain(
      `Restart "aata --config '${configPath}' start"`,
    )
    expect(localeNext).not.toContain("'aata --config")

    const invocationCapture = captureIo()
    expect(
      await runInvocationSet(['mi', 'agente'], {
        configPath,
        locale: 'es-ES',
        yes: true,
        json: true,
        io: invocationCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const invocationNext = (
      parseJson(invocationCapture.out) as { nextSteps: string[] }
    ).nextSteps.join('\n')
    expect(invocationNext).toContain(
      `"aata --config '${configPath}' skill deploy"`,
    )
    expect(invocationNext).toContain(
      `Restart "aata --config '${configPath}' start"`,
    )
    expect(invocationNext).not.toContain("'aata --config")
  })

  it('supports --dry-run and non-interactive confirmation', async () => {
    const dryDir = tempDir()
    const dryConfig = join(dryDir, 'config.json')
    const dryCapture = captureIo()
    expect(
      await runSetupInit({
        configPath: dryConfig,
        agent: ['generic-cli'],
        locale: ['en-US'],
        dryRun: true,
        json: true,
        io: dryCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const dryPayload = parseJson(dryCapture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(dryPayload.status).toBe('planned')
    expect(dryPayload.changed).toBe(false)
    expect(dryPayload.actions.length).toBeGreaterThan(0)
    expect(existsSync(join(dryDir, 'setup.json'))).toBe(false)
    expect(existsSync(join(dryDir, 'skill-package'))).toBe(false)

    const confirmDir = tempDir()
    const confirmConfig = join(confirmDir, 'config.json')
    const confirmCapture = captureIo()
    expect(
      await runSetupInit({
        configPath: confirmConfig,
        agent: ['generic-cli'],
        locale: ['en-US'],
        json: true,
        io: confirmCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(confirmCapture.out)).toMatchObject({
      status: 'needs_confirmation',
    })
    expect(existsSync(join(confirmDir, 'setup.json'))).toBe(false)

    const ttyCapture = captureIo()
    let prompted = false
    const ttyCode = await runSetupInit({
      configPath: confirmConfig,
      agent: ['generic-cli'],
      locale: ['en-US'],
      io: ttyCapture.io,
      interactive: true,
      prompt: scriptedPrompt({
        confirm: () => {
          prompted = true
          return true
        },
      }),
    })
    expect(ttyCode).toBe(0)
    expect(prompted).toBe(true)
    expect(existsSync(join(confirmDir, 'setup.json'))).toBe(true)
  })
})

describe('aata setup pair', () => {
  const fixtureUrl = new URL(
    '../../../tests/fixtures/alexa/en-US.json',
    import.meta.url,
  )

  function envelopeFor(
    userId: string,
    deviceId: string,
    applicationId = 'amzn1.ask.skill.test',
  ): Record<string, unknown> {
    const all = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    const envelope = all['askAgent']!
    ;(
      envelope['context'] as { System: { user: { userId: string } } }
    ).System.user.userId = userId
    ;(
      envelope['context'] as { System: { device: { deviceId: string } } }
    ).System.device.deviceId = deviceId
    ;(
      envelope['context'] as {
        System: { application: { applicationId: string } }
      }
    ).System.application.applicationId = applicationId
    ;(
      envelope['session'] as { application: { applicationId: string } }
    ).application.applicationId = applicationId
    return envelope
  }

  const fakeVerifiers = {
    signatureVerifier: { verify: async () => undefined },
    timestampVerifier: { verify: async () => undefined },
  }

  it('captures a verified candidate as clean stdout JSON with zero disk writes', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const capture = captureIo()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const runPromise = runSetupPair({
      configPath,
      applicationId: 'amzn1.ask.skill.test',
      port,
      timeoutMs: 5000,
      onListening: listening,
      json: true,
      io: capture.io,
      interactive: false,
      ...fakeVerifiers,
    })
    await ready
    const response = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(
        envelopeFor('amzn1.ask.account.paired', 'amzn1.ask.device.paired'),
      ),
    })
    expect(response.status).toBe(403)
    expect(await runPromise).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
      data: { applicationId: string; userId: string; deviceId: string }
      nextSteps: string[]
    }
    expect(payload.status).toBe('ready')
    expect(payload.changed).toBe(false)
    expect(payload.actions).toEqual([])
    expect(payload.data).toEqual({
      applicationId: 'amzn1.ask.skill.test',
      userId: 'amzn1.ask.account.paired',
      deviceId: 'amzn1.ask.device.paired',
    })
    const pairedNext = payload.nextSteps.join('\n')
    expect(pairedNext).toContain(
      `aata --config ${configPath} setup --resume --user-id amzn1.ask.account.paired --yes --json`,
    )
    expect(pairedNext).toContain(
      `aata --config ${configPath} echo bind --ask-device-id amzn1.ask.device.paired --device "<name>" --yes --json`,
    )
    expect(capture.err.join('\n')).toContain(
      `Pairing listener ready on http://127.0.0.1:${String(port)}/alexa`,
    )
    expect(capture.err.join('\n')).toContain('HTTP 403')
    expect(capture.out.join('\n')).not.toContain('Pairing listener ready')
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    expect(existsSync(configPath)).toBe(false)
  })

  it('logs sanitized rejection diagnostics to stderr while keeping stdout JSON clean', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const capture = captureIo()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const runPromise = runSetupPair({
      configPath,
      applicationId: 'amzn1.ask.skill.test',
      port,
      timeoutMs: 5000,
      onListening: listening,
      json: true,
      io: capture.io,
      interactive: false,
      signatureVerifier: {
        verify: async (_body, headers) => {
          if (headers['signature'] === 'secret-bad-signature') {
            throw new Error('bad signature secret-bad-signature')
          }
        },
      },
      timestampVerifier: { verify: async () => undefined },
    })
    await ready
    const badSignature = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://secret.example/cert.pem',
        signature: 'secret-bad-signature',
      },
      body: JSON.stringify({ secret: 'top-secret-body' }),
    })
    expect(badSignature.status).toBe(403)
    expect(await badSignature.json()).toEqual({ error: 'pairing_required' })

    const mismatch = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify({
        ...envelopeFor(
          'amzn1.ask.account.secret-other',
          'amzn1.ask.device.secret-other',
          'amzn1.ask.skill.secret-other',
        ),
        secret: 'top-secret-body',
      }),
    })
    expect(mismatch.status).toBe(403)
    expect(await mismatch.json()).toEqual({ error: 'pairing_required' })

    const paired = await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(
        envelopeFor('amzn1.ask.account.paired', 'amzn1.ask.device.paired'),
      ),
    })
    expect(paired.status).toBe(403)
    expect(await runPromise).toBe(0)

    const err = capture.err.join('\n')
    expect(err).toContain(
      'Pairing listener ignored a POST /alexa request: Invalid Alexa request signature.',
    )
    expect(err).toContain(
      'Pairing listener ignored a POST /alexa request: applicationId mismatch.',
    )
    expect(err).not.toContain('secret-bad-signature')
    expect(err).not.toContain('secret.example')
    expect(err).not.toContain('secret-other')
    expect(err).not.toContain('top-secret-body')
    expect(capture.out.join('\n')).not.toContain('Pairing listener ignored')
    expect(parseJson(capture.out)).toMatchObject({
      status: 'ready',
      data: {
        applicationId: 'amzn1.ask.skill.test',
        userId: 'amzn1.ask.account.paired',
      },
    })
  })

  it('uses setup.json applicationId and suggests security users add for config.json', async () => {
    const draftDir = tempDir()
    const draftConfig = join(draftDir, 'config.json')
    expect(
      await runSetupInit({
        configPath: draftConfig,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runSkillConfigure({
        configPath: draftConfig,
        skillId: 'amzn1.ask.skill.frommstate',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const port = await freePort()
    const capture = captureIo()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const runPromise = runSetupPair({
      configPath: draftConfig,
      port,
      timeoutMs: 5000,
      onListening: listening,
      json: true,
      io: capture.io,
      interactive: false,
      ...fakeVerifiers,
    })
    await ready
    await fetch(`http://127.0.0.1:${String(port)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(
        envelopeFor(
          'amzn1.ask.account.frommstate',
          'amzn1.ask.device.state',
          'amzn1.ask.skill.frommstate',
        ),
      ),
    })
    expect(await runPromise).toBe(0)
    const payload = parseJson(capture.out) as {
      nextSteps: string[]
      data: { applicationId: string }
    }
    expect(payload.data.applicationId).toBe('amzn1.ask.skill.frommstate')
    expect(payload.nextSteps.join('\n')).toContain(
      `aata --config ${draftConfig} setup --resume --user-id amzn1.ask.account.frommstate --yes --json`,
    )

    const configDir = tempDir()
    const configPath = writeCliConfig(configDir)
    const configPort = await freePort()
    const configCapture = captureIo()
    let configListening = (): void => undefined
    const configReady = new Promise<void>((resolve) => {
      configListening = resolve
    })
    const configRun = runSetupPair({
      configPath,
      port: configPort,
      timeoutMs: 5000,
      onListening: configListening,
      json: true,
      io: configCapture.io,
      interactive: false,
      ...fakeVerifiers,
    })
    await configReady
    await fetch(`http://127.0.0.1:${String(configPort)}/alexa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        signaturecertchainurl: 'https://speechlet.abslb-a-tf.example/cert.pem',
        signature: 'mock-signature',
      },
      body: JSON.stringify(
        envelopeFor('amzn1.ask.account.config', 'amzn1.ask.device.config'),
      ),
    })
    expect(await configRun).toBe(0)
    const configPayload = parseJson(configCapture.out) as {
      nextSteps: string[]
    }
    const configNext = configPayload.nextSteps.join('\n')
    expect(configNext).toContain(
      `aata --config ${configPath} security users add amzn1.ask.account.config --yes`,
    )
    expect(configNext).toContain(
      `aata --config ${configPath} echo bind --ask-device-id amzn1.ask.device.config --device "<name>" --yes --json`,
    )
  })

  it('fails closed with actionable errors for missing id, timeout, invalid options, and busy port', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const noId = captureIo()
    expect(
      await runSetupPair({
        configPath,
        json: true,
        io: noId.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(noId.out)).toMatchObject({
      error: { code: 'PAIRING_APPLICATION_ID_REQUIRED' },
    })

    const invalidTimeout = captureIo()
    expect(
      await runSetupPair({
        configPath,
        applicationId: 'amzn1.ask.skill.test',
        timeout: 1,
        json: true,
        io: invalidTimeout.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(invalidTimeout.out)).toMatchObject({
      error: { code: 'PAIRING_INVALID_TIMEOUT' },
    })

    const invalidPort = captureIo()
    expect(
      await runSetupPair({
        configPath,
        applicationId: 'amzn1.ask.skill.test',
        port: 0,
        json: true,
        io: invalidPort.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(invalidPort.out)).toMatchObject({
      error: { code: 'PAIRING_INVALID_PORT' },
    })

    const timeoutPort = await freePort()
    const timeoutCapture = captureIo()
    expect(
      await runSetupPair({
        configPath,
        applicationId: 'amzn1.ask.skill.test',
        port: timeoutPort,
        timeoutMs: 50,
        json: true,
        io: timeoutCapture.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(timeoutCapture.out)).toMatchObject({
      error: { code: 'PAIRING_TIMEOUT' },
    })

    const busyPort = await freePort()
    const blocking = createServer()
    await new Promise<void>((resolve) => {
      blocking.listen(busyPort, '127.0.0.1', () => resolve())
    })
    try {
      const busyCapture = captureIo()
      const code = await runSetupPair({
        configPath,
        applicationId: 'amzn1.ask.skill.test',
        port: busyPort,
        timeoutMs: 1000,
        json: true,
        io: busyCapture.io,
        interactive: false,
      })
      expect(code).toBe(1)
      const payload = parseJson(busyCapture.out) as {
        error: { code: string; message: string }
        nextSteps?: string[]
      }
      expect(payload.error.code).toBe('PAIRING_PORT_IN_USE')
      expect(payload.error.message).toContain(
        `aata --config ${configPath} start`,
      )
      const busyNext = payload.nextSteps?.join('\n') ?? ''
      expect(busyNext).toContain(`aata --config ${configPath} start`)
      expect(busyNext).toContain(`aata --config ${configPath} setup pair`)
    } finally {
      await new Promise<void>((resolve) => blocking.close(() => resolve()))
    }
  })

  it('returns cancelled with exit code 0 on SIGINT', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const port = await freePort()
    const capture = captureIo()
    let listening = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    const runPromise = runSetupPair({
      configPath,
      applicationId: 'amzn1.ask.skill.test',
      port,
      timeoutMs: 5000,
      onListening: listening,
      json: true,
      io: capture.io,
      interactive: false,
    })
    await ready
    process.emit('SIGINT')
    expect(await runPromise).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({
      status: 'cancelled',
      changed: false,
    })
  })
})

describe('Commander routing for setup root and subcommands', () => {
  it('accepts --application-id before and after the setup pair subcommand', async () => {
    const invalidTimeout = async (args: string[]) => {
      const dir = tempDir()
      const configPath = join(dir, 'config.json')
      const result = await runMainJson([
        ...args,
        '--timeout',
        '1',
        '--config',
        configPath,
        '--json',
      ])
      expect(result.code).toBe(1)
      expect(result.payload).toMatchObject({
        error: { code: 'PAIRING_INVALID_TIMEOUT' },
      })
    }
    await invalidTimeout([
      'setup',
      'pair',
      '--application-id',
      'amzn1.ask.skill.main',
    ])
    await invalidTimeout([
      'setup',
      '--application-id',
      'amzn1.ask.skill.main',
      'pair',
    ])
  })

  it('keeps setup --resume, setup --dry-run, and setup subcommands routable', async () => {
    const statusDir = tempDir()
    const statusConfig = join(statusDir, 'config.json')
    const status = await runMainJson([
      'setup',
      'status',
      '--config',
      statusConfig,
      '--json',
    ])
    expect(status.code).toBe(0)
    expect((status.payload.data as { state: string }).state).toBe(
      'unconfigured',
    )

    const statusBefore = await runMainJson([
      '--config',
      statusConfig,
      '--json',
      'setup',
      'status',
    ])
    expect(statusBefore.code).toBe(0)
    expect((statusBefore.payload.data as { state: string }).state).toBe(
      'unconfigured',
    )

    const initDir = tempDir()
    const initConfig = join(initDir, 'config.json')
    const init = await runMainJson([
      'setup',
      'init',
      '--agent',
      'generic-cli',
      '--locale',
      'en-US',
      '--config',
      initConfig,
      '--yes',
      '--json',
    ])
    expect(init.code).toBe(0)
    expect(existsSync(join(initDir, 'setup.json'))).toBe(true)
    expect(existsSync(join(initDir, 'skill-package', 'skill.json'))).toBe(true)

    const resume = await runMainJson([
      'setup',
      '--resume',
      '--application-id',
      'amzn1.ask.skill.main',
      '--user-id',
      'amzn1.ask.account.main',
      '--config',
      initConfig,
      '--yes',
      '--json',
    ])
    expect(resume.code).toBe(0)
    expect(resume.payload).toMatchObject({ status: 'ready' })
    expect(existsSync(initConfig)).toBe(true)

    const dryDir = tempDir()
    const dryConfig = join(dryDir, 'config.json')
    const dry = await runMainJson([
      'setup',
      '--dry-run',
      '--config',
      dryConfig,
      '--json',
    ])
    expect(dry.code).toBe(0)
    expect(dry.payload).toMatchObject({
      status: 'planned',
      changed: false,
    })
    expect((dry.payload['actions'] as unknown[]).length).toBeGreaterThan(0)
    expect(existsSync(join(dryDir, 'setup.json'))).toBe(false)

    const pair = await runMainJson([
      'setup',
      'pair',
      '--application-id',
      'amzn1.ask.skill.main',
      '--timeout',
      '1',
      '--config',
      statusConfig,
      '--json',
    ])
    expect(pair.code).toBe(1)
    expect(pair.payload).toMatchObject({
      error: { code: 'PAIRING_INVALID_TIMEOUT' },
    })

    const freshDir = tempDir()
    const freshConfig = join(freshDir, 'config.json')
    const fresh = await runMainJson([
      'setup',
      '--agent',
      'generic-cli',
      '--locale',
      'en-US',
      '--application-id',
      'amzn1.ask.skill.fresh',
      '--user-id',
      'amzn1.ask.account.fresh',
      '--config',
      freshConfig,
      '--yes',
      '--json',
    ])
    expect(fresh.code).toBe(0)
    expect(fresh.payload).toMatchObject({ status: 'ready' })
    expect(existsSync(freshConfig)).toBe(true)

    const cliDir = tempDir()
    const cliConfig = writeCliConfig(cliDir, {
      allowedUserIds: ['amzn1.ask.account.cli'],
    })
    const users = await runMainJson([
      'security',
      'users',
      'add',
      'amzn1.ask.account.cli2',
      '--yes',
      '--json',
      '--config',
      cliConfig,
    ])
    expect(users.code).toBe(0)
    expect(users.payload).toMatchObject({
      status: 'updated',
      data: {
        mode: 'config',
        allowedUserIds: ['amzn1.ask.account.cli', 'amzn1.ask.account.cli2'],
      },
    })

    const configured = await runMainJson([
      'skill',
      'configure',
      '--endpoint-url',
      'https://cli.example.test/alexa',
      '--ssl-cert',
      'Trusted',
      '--skill-id',
      'amzn1.ask.skill.cli',
      '--yes',
      '--json',
      '--config',
      cliConfig,
    ])
    expect(configured.code).toBe(0)
    expect(configured.payload).toMatchObject({ status: 'updated' })

    const fixture = fileURLToPath(
      new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
    )
    const echo = await runMainJson([
      'echo',
      'setup',
      '--device',
      'Office',
      '--no-proactive',
      '--binary',
      fixture,
      '--yes',
      '--json',
      '--config',
      cliConfig,
    ])
    expect(echo.code).toBe(0)
    expect(echo.payload).toMatchObject({ status: 'updated' })

    const cliConfigRaw = JSON.parse(readFileSync(cliConfig, 'utf8')) as {
      alexa: {
        allowedUserIds: string[]
        endpointUrl: string
        sslCertificateType: string
        applicationId: string
      }
      outbound: {
        alexa: { enabled: boolean; mode: string; defaultDevice: string }
      }
      notifications: { enabled: boolean; channels: unknown[] }
    }
    expect(cliConfigRaw.alexa).toMatchObject({
      allowedUserIds: ['amzn1.ask.account.cli', 'amzn1.ask.account.cli2'],
      endpointUrl: 'https://cli.example.test/alexa',
      sslCertificateType: 'Trusted',
      applicationId: 'amzn1.ask.skill.cli',
    })
    expect(cliConfigRaw.outbound.alexa).toMatchObject({
      enabled: true,
      mode: 'speak',
      defaultDevice: 'Office',
    })
    expect(cliConfigRaw.notifications).toEqual({
      enabled: false,
      channels: [],
    })
  })
})

describe('setup --resume non-interactive handoff', () => {
  it('finalizes from setup state applicationId with --user-id and supports dry-run', async () => {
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
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.resume',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const beforeSetup = readFileSync(join(dir, 'setup.json'), 'utf8')

    const dryCapture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        userId: ['amzn1.ask.account.resume'],
        dryRun: true,
        json: true,
        io: dryCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const dryPayload = parseJson(dryCapture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(dryPayload.status).toBe('planned')
    expect(dryPayload.changed).toBe(false)
    expect(dryPayload.actions.length).toBeGreaterThan(0)
    expect(existsSync(configPath)).toBe(false)
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).toBe(beforeSetup)

    const resumeCapture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        userId: ['amzn1.ask.account.resume'],
        yes: true,
        json: true,
        io: resumeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(resumeCapture.out)).toMatchObject({ status: 'ready' })
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
      alexa: {
        applicationId: string
        allowedUserIds: string[]
      }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.resume')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.resume'])
  })

  it('finalizes with both applicationId and allowedUserIds already in setup state', async () => {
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
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.both',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runSecurityUsersAdd('amzn1.ask.account.both', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(capture.out)).toMatchObject({ status: 'ready' })
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
      alexa: { applicationId: string; allowedUserIds: string[] }
    }
    expect(config.alexa.applicationId).toBe('amzn1.ask.skill.both')
    expect(config.alexa.allowedUserIds).toEqual(['amzn1.ask.account.both'])
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
  })
})

describe('finalStartInstructions amazonMode', () => {
  const settings = {
    enabledLocales: ['en-US' as const],
    defaultLocale: 'en-US' as const,
    invocationNames: { 'en-US': 'my agent' },
    endpointUrl: 'https://voice.example.test/alexa',
  }

  it('defaults to the manual console instructions', () => {
    const lines = finalStartInstructions(settings, 3456).join('\n')
    expect(lines).toContain(
      '4. In Alexa Developer Console, open Test and select Development.',
    )
    expect(lines).toContain(
      '5. Test in the simulator or on an Echo registered to the same Amazon developer',
    )
    expect(lines).toContain(
      'If the model or endpoint changed, save/build the model again before testing.',
    )
    expect(lines).not.toContain('aata skill deploy')
  })

  it('omits manual console steps in deploy mode and formats the config path', () => {
    const lines = finalStartInstructions(settings, 3456, {
      amazonMode: 'deploy',
      configPath: '/tmp/custom dir/config.json',
    }).join('\n')
    expect(lines).not.toContain('In Alexa Developer Console, open Test')
    expect(lines).toContain(
      '4. Test in the simulator or on an Echo registered to the same Amazon developer',
    )
    expect(lines).not.toContain(
      'If the model or endpoint changed, save/build the model again before testing.',
    )
    expect(lines).toContain(
      `If the model or endpoint changes later, run "aata --config '/tmp/custom dir/config.json' skill deploy" before testing.`,
    )
  })

  it('omits --config for the deploy skill command at the default path', () => {
    const lines = finalStartInstructions(settings, 3456, {
      amazonMode: 'deploy',
      configPath: resolveConfigPath(),
    }).join('\n')
    expect(lines).toContain('run "aata skill deploy" before testing.')
  })
})

describe('setup --resume amazonMode', () => {
  it('uses deploy nextSteps when the draft has ask-cli publishing configured', async () => {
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
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.deployed-draft',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state).not.toBeNull()
    const alexa = state!.draft['alexa'] as Record<string, unknown>
    alexa['publishing'] = { profile: 'default' }
    writeFileSync(join(dir, 'setup.json'), serializeSetupState(state!))

    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        userId: ['amzn1.ask.account.deployed-draft'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const nextSteps = payload.nextSteps.join('\n')
    expect(nextSteps).not.toContain(
      'In Alexa Developer Console, open Test and select Development.',
    )
    expect(nextSteps).toContain(
      '4. Test in the simulator or on an Echo registered to the same Amazon developer',
    )
    expect(nextSteps).toContain(
      `run "aata --config ${configPath} skill deploy" before testing.`,
    )
  })

  it('keeps manual console steps when no publishing config exists', async () => {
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
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.manual-draft',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)

    const capture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        userId: ['amzn1.ask.account.manual-draft'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const nextSteps = payload.nextSteps.join('\n')
    expect(nextSteps).toContain(
      '4. In Alexa Developer Console, open Test and select Development.',
    )
    expect(nextSteps).toContain(
      'If the model or endpoint changed, save/build the model again before testing.',
    )
  })
})

describe('draft skill-package backup cleanup', () => {
  function packageBackupDirectories(dir: string): string[] {
    return readdirSync(dir).filter((entry) => {
      if (!entry.startsWith('skill-package.backup-')) {
        return false
      }
      return lstatSync(join(dir, entry)).isDirectory()
    })
  }

  it('leaves no draft skill-package backups through composable onboarding', async () => {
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
    expect(packageBackupDirectories(dir)).toEqual([])

    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(packageBackupDirectories(dir)).toEqual([])

    expect(
      await runInvocationSet(['mi', 'agente'], {
        configPath,
        locale: 'es-ES',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(packageBackupDirectories(dir)).toEqual([])
    expect(
      readdirSync(dir).some((entry) => entry.startsWith('setup.json.backup-')),
    ).toBe(true)

    const resumeCapture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        applicationId: 'amzn1.ask.skill.composable',
        userId: ['amzn1.ask.account.composable'],
        yes: true,
        json: true,
        io: resumeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(resumeCapture.out)).toMatchObject({ status: 'ready' })
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    expect(packageBackupDirectories(dir)).toEqual([])
    expect(
      readdirSync(dir).filter((entry) =>
        entry.startsWith('setup.json.backup-'),
      ),
    ).toEqual([])
  })

  it('cleans leftover package backups on initial finalization without following symlinks', async () => {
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
    const staleBackup = join(dir, 'skill-package.backup-stale')
    mkdirSync(staleBackup, { recursive: true })
    writeFileSync(join(staleBackup, 'skill.json'), '{}')
    const externalDir = tempDir()
    const externalMarker = join(externalDir, 'keep.txt')
    writeFileSync(externalMarker, 'keep')
    let linked = false
    try {
      symlinkSync(externalDir, join(dir, 'skill-package.backup-link'))
      linked = true
    } catch {
      // Symlink creation may not be permitted on every platform.
    }

    expect(
      await runSetup({
        configPath,
        resume: true,
        applicationId: 'amzn1.ask.skill.cleanup',
        userId: ['amzn1.ask.account.cleanup'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(existsSync(staleBackup)).toBe(false)
    expect(packageBackupDirectories(dir)).toEqual([])
    if (linked) {
      expect(existsSync(externalMarker)).toBe(true)
      expect(
        lstatSync(join(dir, 'skill-package.backup-link')).isSymbolicLink(),
      ).toBe(true)
    }
  })
})
