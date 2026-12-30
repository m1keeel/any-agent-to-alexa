import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AlexaEchoChannelConfigSchema,
  AlexaEndpointUrlSchema,
  AlexaPublishingConfigSchema,
  BridgeConfigSchema,
  ConfigError,
  InvocationNameSchema,
  InvocationNamesSchema,
  NotificationsConfigSchema,
  WebhookChannelConfigSchema,
  expandHome,
  enabledLocalesOf,
  invocationNameOf,
  loadConfig,
  normalizeAlexaEndpointUrl,
  parseConfig,
  resolveConfigPath,
  SESSIONS_TTL_MAX_MS,
  SupportedLocaleSchema,
  speechLanguage,
} from '../src/index.js'
import { baseConfigInput } from './helpers.js'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-config-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeConfig(input: unknown): string {
  const path = join(tempDir(), 'config.json')
  writeFileSync(path, JSON.stringify(input))
  return path
}

describe('BridgeConfigSchema', () => {
  it('applies documented defaults', () => {
    const config = parseConfig(baseConfigInput(), {})
    expect(config.server).toEqual({ host: '127.0.0.1', port: 3456 })
    expect(config.localApi.enabled).toBe(true)
    expect(config.alexa.defaultLocale).toBe('es-ES')
    expect(config.alexa.syncBudgetMs).toBe(5000)
    expect(config.alexa.devBypassSignature).toBe(false)
    expect(config.defaults.securityMode).toBe('read-only')
    expect(config.defaults.jobTimeoutMs).toBe(300000)
    expect(config.voice.maxSpokenChars).toBe(600)
    expect(config.voice.maxSentences).toBe(3)
    expect(config.sessions.resetOnLaunch).toBe(false)
    expect(config.sessions.ttlMs).toBe(0)
    expect(config.security).toEqual({
      approvalTtlMs: 180000,
      maxPinAttempts: 3,
      lockoutDurationMs: 300000,
    })
    expect(config.alexa.progressiveResponse).toEqual({
      enabled: true,
      delayMs: 1200,
      timeoutMs: 1500,
      maxDirectives: 2,
      minUpdateIntervalMs: 2400,
    })
    expect(config.voice.dialogStyle).toBe('live')
    expect(config.voice.progressDetail).toBe('smart')
    expect(config.voice.llmSummarizer).toEqual({
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      model: 'gpt-4o-mini',
      timeoutMs: 1500,
      minCharsForLlm: 240,
    })
  })

  it('requires pinHash and pinSalt to be configured together', () => {
    const hashOnly = baseConfigInput()
    hashOnly['security'] = { pinHash: 'a'.repeat(64) }
    expect(BridgeConfigSchema.safeParse(hashOnly).success).toBe(false)

    const saltOnly = baseConfigInput()
    saltOnly['security'] = { pinSalt: 'b'.repeat(32) }
    expect(BridgeConfigSchema.safeParse(saltOnly).success).toBe(false)

    const both = baseConfigInput()
    both['security'] = { pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) }
    expect(BridgeConfigSchema.safeParse(both).success).toBe(true)
  })

  it('validates PIN hash/salt shapes and security bounds', () => {
    const badHash = baseConfigInput()
    badHash['security'] = { pinHash: 'xyz', pinSalt: 'b'.repeat(32) }
    expect(BridgeConfigSchema.safeParse(badHash).success).toBe(false)

    const tooShortTtl = baseConfigInput()
    tooShortTtl['security'] = { approvalTtlMs: 1000 }
    expect(BridgeConfigSchema.safeParse(tooShortTtl).success).toBe(false)

    const tooManyAttempts = baseConfigInput()
    tooManyAttempts['security'] = { maxPinAttempts: 11 }
    expect(BridgeConfigSchema.safeParse(tooManyAttempts).success).toBe(false)
  })

  it('defaults sslCertificateType and leaves publishing optional', () => {
    const config = parseConfig(baseConfigInput(), {})
    expect(config.alexa.sslCertificateType).toBe('Wildcard')
    expect(config.alexa.publishing).toBeUndefined()

    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['sslCertificateType'] =
      'Trusted'
    const trusted = parseConfig(input, {})
    expect(trusted.alexa.sslCertificateType).toBe('Trusted')
  })

  it('validates the ask-cli publishing block', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['publishing'] = {
      profile: 'aata',
      vendorId: 'VENDOR_1',
      buildPollIntervalMs: 5000,
      buildTimeoutMs: 120000,
    }
    const published = parseConfig(input, {})
    expect(published.alexa.publishing).toEqual({
      provider: 'ask-cli',
      binary: 'ask',
      profile: 'aata',
      vendorId: 'VENDOR_1',
      buildPollIntervalMs: 5000,
      buildTimeoutMs: 120000,
    })
  })

  it('rejects invalid ssl certificate and publishing values', () => {
    const invalidSsl = baseConfigInput()
    ;(invalidSsl['alexa'] as Record<string, unknown>)['sslCertificateType'] =
      'SelfSigned'
    expect(BridgeConfigSchema.safeParse(invalidSsl).success).toBe(false)

    const emptyBinary = baseConfigInput()
    ;(emptyBinary['alexa'] as Record<string, unknown>)['publishing'] = {
      binary: '   ',
    }
    expect(BridgeConfigSchema.safeParse(emptyBinary).success).toBe(false)

    const emptyProfile = baseConfigInput()
    ;(emptyProfile['alexa'] as Record<string, unknown>)['publishing'] = {
      profile: '',
    }
    expect(BridgeConfigSchema.safeParse(emptyProfile).success).toBe(false)

    const tooFast = baseConfigInput()
    ;(tooFast['alexa'] as Record<string, unknown>)['publishing'] = {
      buildPollIntervalMs: 100,
    }
    expect(BridgeConfigSchema.safeParse(tooFast).success).toBe(false)

    const tooShort = baseConfigInput()
    ;(tooShort['alexa'] as Record<string, unknown>)['publishing'] = {
      buildTimeoutMs: 1000,
    }
    expect(BridgeConfigSchema.safeParse(tooShort).success).toBe(false)
  })

  it('enforces publishing upper bounds, provider and vendorId shape', () => {
    const tooSlow = baseConfigInput()
    ;(tooSlow['alexa'] as Record<string, unknown>)['publishing'] = {
      buildPollIntervalMs: 30001,
    }
    expect(BridgeConfigSchema.safeParse(tooSlow).success).toBe(false)

    const tooLong = baseConfigInput()
    ;(tooLong['alexa'] as Record<string, unknown>)['publishing'] = {
      buildTimeoutMs: 300001,
    }
    expect(BridgeConfigSchema.safeParse(tooLong).success).toBe(false)

    const badProvider = baseConfigInput()
    ;(badProvider['alexa'] as Record<string, unknown>)['publishing'] = {
      provider: 'smapi',
    }
    expect(BridgeConfigSchema.safeParse(badProvider).success).toBe(false)

    const emptyVendor = baseConfigInput()
    ;(emptyVendor['alexa'] as Record<string, unknown>)['publishing'] = {
      vendorId: '   ',
    }
    expect(BridgeConfigSchema.safeParse(emptyVendor).success).toBe(false)
  })

  it('accepts the Phase 2 progressive response and LLM summarizer settings', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['progressiveResponse'] = {
      enabled: false,
      delayMs: 500,
      timeoutMs: 800,
    }
    ;(input['voice'] as Record<string, unknown>) = {
      llmSummarizer: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKeyEnv: 'OLLAMA_API_KEY',
        model: 'llama3.2',
        timeoutMs: 900,
        minCharsForLlm: 300,
      },
    }
    const parsed = parseConfig(input, {})
    expect(parsed.alexa.progressiveResponse.enabled).toBe(false)
    expect(parsed.voice.llmSummarizer.enabled).toBe(true)
    expect(parsed.voice.llmSummarizer.model).toBe('llama3.2')
    expect(parsed.voice.llmSummarizer.minCharsForLlm).toBe(300)
  })

  it('accepts es-US as a first-class locale and maps speech language', () => {
    expect(SupportedLocaleSchema.parse('es-US')).toBe('es-US')
    expect(SupportedLocaleSchema.safeParse('es-AR').success).toBe(false)
    expect(speechLanguage('es-US')).toBe('es-US')
    expect(speechLanguage('es_us')).toBe('es-US')
    expect(speechLanguage('es-AR')).toBe('es-ES')
  })

  it('accepts antigravity as a first-class driver kind', () => {
    const input = baseConfigInput()
    ;(input['agents'] as Record<string, Record<string, unknown>>)['agy'] = {
      driver: 'antigravity',
      displayName: 'Antigravity',
      aliases: ['antigravity', 'agy'],
      enabled: true,
      driverConfig: { agyBinary: 'agy', sandbox: false, model: 'agy-pro' },
    }
    const parsed = parseConfig(input, {})
    expect(parsed.agents['agy']?.driver).toBe('antigravity')
  })

  it('rejects unknown driver kinds', () => {
    const input = baseConfigInput()
    ;(input['agents'] as Record<string, Record<string, unknown>>)['future'] = {
      driver: 'unknown-agent',
      displayName: 'Future',
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it('validates session TTL bounds and defaults fail-safe', () => {
    const negative = baseConfigInput()
    negative['sessions'] = { ttlMs: -1 }
    expect(BridgeConfigSchema.safeParse(negative).success).toBe(false)

    const tooLong = baseConfigInput()
    tooLong['sessions'] = { ttlMs: SESSIONS_TTL_MAX_MS + 1 }
    expect(BridgeConfigSchema.safeParse(tooLong).success).toBe(false)

    const fractional = baseConfigInput()
    fractional['sessions'] = { ttlMs: 1.5 }
    expect(BridgeConfigSchema.safeParse(fractional).success).toBe(false)

    const custom = baseConfigInput()
    custom['sessions'] = { resetOnLaunch: false, ttlMs: 60_000 }
    const parsed = parseConfig(custom, {})
    expect(parsed.sessions).toEqual({ resetOnLaunch: false, ttlMs: 60_000 })
  })

  it('rejects an empty allowedUserIds list (fail-closed)', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['allowedUserIds'] = []
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
  })

  it('rejects an empty applicationId (fail-closed)', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['applicationId'] = '   '
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
  })

  it('rejects non-loopback localApi.host', () => {
    const input = baseConfigInput()
    ;(input['localApi'] as Record<string, unknown>)['host'] = '0.0.0.0'
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
  })

  it('rejects localApi.port equal to server.port', () => {
    const input = baseConfigInput()
    ;(input['localApi'] as Record<string, unknown>)['port'] = 3456
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
  })

  it('rejects unknown default agent/workspace references', () => {
    const badAgent = baseConfigInput()
    ;(badAgent['defaults'] as Record<string, unknown>) = { agentId: 'missing' }
    expect(BridgeConfigSchema.safeParse(badAgent).success).toBe(false)

    const badWorkspace = baseConfigInput()
    ;(badWorkspace['defaults'] as Record<string, unknown>) = {
      workspaceId: 'missing',
    }
    expect(BridgeConfigSchema.safeParse(badWorkspace).success).toBe(false)
  })

  it('rejects workspace references to unknown agents', () => {
    const input = baseConfigInput()
    ;(input['workspaces'] as Record<string, unknown>) = {
      repo: {
        path: '/tmp/repo',
        displayName: 'Repo',
        defaultAgentId: 'missing',
        securityModeOverrides: { ghost: 'auto' },
      },
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it('rejects syncBudgetMs outside 1000..6500', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 8000
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it('keeps version-1 configs without new Alexa fields valid', () => {
    const config = parseConfig(baseConfigInput(), {})
    expect(config.alexa.enabledLocales).toBeUndefined()
    expect(config.alexa.invocationNames).toEqual({})
    expect(enabledLocalesOf(config)).toEqual(['es-ES'])
    expect(invocationNameOf(config, 'es-ES')).toBe('mi agente')
    expect(invocationNameOf(config, 'en-US')).toBe('my agent')
  })

  it('resolves enabled locales and invocation overrides', () => {
    const input = baseConfigInput()
    const alexa = input['alexa'] as Record<string, unknown>
    alexa['defaultLocale'] = 'en-US'
    alexa['enabledLocales'] = ['en-US', 'es-ES']
    alexa['invocationNames'] = { 'en-US': 'my coding agent' }
    const config = parseConfig(input, {})
    expect(enabledLocalesOf(config)).toEqual(['en-US', 'es-ES'])
    expect(invocationNameOf(config, 'en-US')).toBe('my coding agent')
    expect(invocationNameOf(config, 'es-ES')).toBe('mi agente')
  })

  it('rejects duplicate enabled locales and a default outside the list', () => {
    const duplicate = baseConfigInput()
    ;(duplicate['alexa'] as Record<string, unknown>)['enabledLocales'] = [
      'en-US',
      'en-US',
    ]
    expect(BridgeConfigSchema.safeParse(duplicate).success).toBe(false)

    const outside = baseConfigInput()
    ;(outside['alexa'] as Record<string, unknown>)['enabledLocales'] = ['en-US']
    expect(BridgeConfigSchema.safeParse(outside).success).toBe(false)
  })

  it('rejects invocation overrides for disabled locales', () => {
    const input = baseConfigInput()
    const alexa = input['alexa'] as Record<string, unknown>
    alexa['enabledLocales'] = ['es-ES']
    alexa['invocationNames'] = { 'en-US': 'my agent' }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)

    const legacy = baseConfigInput()
    ;(legacy['alexa'] as Record<string, unknown>)['invocationNames'] = {
      'en-US': 'my agent',
    }
    expect(BridgeConfigSchema.safeParse(legacy).success).toBe(false)
  })

  it('accepts valid invocation names and rejects unsafe ones', () => {
    for (const value of [
      'mi agente',
      'my agent',
      'mi equipo de código',
      "my dog's agent",
    ]) {
      const result = InvocationNameSchema.safeParse(value)
      expect(result.success, value).toBe(true)
    }
    for (const value of [
      'agente',
      'alexa assistant',
      'my echo',
      'my agent 2',
      'my/agent',
      'my agent!',
      'de agente',
      "my 'agent",
    ]) {
      expect(
        InvocationNameSchema.safeParse(value).success,
        `${value} should be rejected`,
      ).toBe(false)
    }
    expect(
      InvocationNamesSchema.safeParse({ 'es-ES': "mi dog's agente" }).success,
    ).toBe(false)
    expect(
      InvocationNamesSchema.safeParse({ 'en-US': "my dog's agent" }).success,
    ).toBe(true)
    expect(InvocationNameSchema.parse('  MI   Agente  ')).toBe('mi agente')
  })

  it('accepts only public HTTPS /alexa endpoint URLs and normalizes a trailing slash', () => {
    expect(AlexaEndpointUrlSchema.parse('https://example.test/alexa')).toBe(
      'https://example.test/alexa',
    )
    expect(AlexaEndpointUrlSchema.parse('https://example.test/alexa/')).toBe(
      'https://example.test/alexa',
    )
    expect(normalizeAlexaEndpointUrl('https://example.com/alexa/')).toBe(
      'https://example.com/alexa',
    )
    for (const value of [
      'http://example.test/alexa',
      'https://user:pass@example.test/alexa',
      'https://example.test/alexa?x=1',
      'https://example.test/alexa#fragment',
      'https://example.test/other',
    ]) {
      expect(AlexaEndpointUrlSchema.safeParse(value).success, value).toBe(false)
    }
    for (const value of [
      'https://localhost/alexa',
      'https://LOCALHOST/alexa',
      'https://127.0.0.1/alexa',
      'https://127.0.0.2/alexa',
      'https://127.255.255.255/alexa',
      'https://0.0.0.0/alexa',
      'https://[::1]/alexa',
      'https://[0:0:0:0:0:0:0:1]/alexa',
      'https://[::]/alexa',
      'https://[0:0:0:0:0:0:0:0]/alexa',
      'https://[::ffff:127.0.0.1]/alexa',
      'https://[::ffff:7f00:2]/alexa',
      'https://[::ffff:0.0.0.0]/alexa',
      'https://foo.localhost/alexa',
    ]) {
      const result = AlexaEndpointUrlSchema.safeParse(value)
      expect(result.success, value).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0]?.message).toBe(
          'endpointUrl must be a publicly reachable HTTPS host, not a loopback address',
        )
      }
    }
    expect(AlexaEndpointUrlSchema.safeParse('https://::1/alexa').success).toBe(
      false,
    )
  })
})

function configValidationFailure(input: unknown): ConfigError {
  try {
    parseConfig(input, {})
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    return error as ConfigError
  }
  throw new Error('expected configuration to be rejected')
}

describe('strict config validation (#85)', () => {
  it('fails closed with CONFIG_VALIDATION_FAILED for typo keys', () => {
    const cases: Array<{
      label: string
      patch: (input: Record<string, unknown>) => void
      key: string
    }> = [
      {
        label: 'storage.sqlitePath',
        patch: (input) => {
          input['storage'] = { sqlitePath: '/tmp/bridge.db' }
        },
        key: 'sqlitePath',
      },
      {
        label: 'workspaces.<id>.securityMode',
        patch: (input) => {
          input['workspaces'] = {
            repo: {
              path: '/tmp/repo',
              displayName: 'Repo',
              securityMode: 'auto',
            },
          }
        },
        key: 'securityMode',
      },
      {
        label: 'alexa.invocationName',
        patch: (input) => {
          ;(input['alexa'] as Record<string, unknown>)['invocationName'] =
            'my agent'
        },
        key: 'invocationName',
      },
      {
        label: 'unknown top-level key',
        patch: (input) => {
          input['unexpectedRootKey'] = true
        },
        key: 'unexpectedRootKey',
      },
      {
        label: 'alexa unknown key',
        patch: (input) => {
          ;(input['alexa'] as Record<string, unknown>)['unexpectedAlexaKey'] =
            true
        },
        key: 'unexpectedAlexaKey',
      },
      {
        label: 'alexa.progressiveResponse unknown key',
        patch: (input) => {
          ;(input['alexa'] as Record<string, unknown>)['progressiveResponse'] =
            { unexpectedProgressKey: true }
        },
        key: 'unexpectedProgressKey',
      },
      {
        label: 'alexa.publishing unknown key',
        patch: (input) => {
          ;(input['alexa'] as Record<string, unknown>)['publishing'] = {
            profile: 'aata',
            unexpectedPublishingKey: true,
          }
        },
        key: 'unexpectedPublishingKey',
      },
      {
        label: 'alexa.invocationNames unknown locale',
        patch: (input) => {
          ;(input['alexa'] as Record<string, unknown>)['invocationNames'] = {
            'fr-FR': 'mon agent',
          }
        },
        key: 'fr-FR',
      },
      {
        label: 'server unknown key',
        patch: (input) => {
          input['server'] = { unexpectedServerKey: true }
        },
        key: 'unexpectedServerKey',
      },
      {
        label: 'localApi unknown key',
        patch: (input) => {
          input['localApi'] = { unexpectedLocalApiKey: true }
        },
        key: 'unexpectedLocalApiKey',
      },
      {
        label: 'agents.<id> unknown key',
        patch: (input) => {
          const agents = input['agents'] as Record<
            string,
            Record<string, unknown>
          >
          ;(agents['claude'] as Record<string, unknown>)['unexpectedAgentKey'] =
            true
        },
        key: 'unexpectedAgentKey',
      },
      {
        label: 'defaults unknown key',
        patch: (input) => {
          input['defaults'] = { unexpectedDefaultsKey: true }
        },
        key: 'unexpectedDefaultsKey',
      },
      {
        label: 'voice unknown key',
        patch: (input) => {
          input['voice'] = { unexpectedVoiceKey: true }
        },
        key: 'unexpectedVoiceKey',
      },
      {
        label: 'voice.llmSummarizer unknown key',
        patch: (input) => {
          input['voice'] = {
            llmSummarizer: { unexpectedSummarizerKey: true },
          }
        },
        key: 'unexpectedSummarizerKey',
      },
      {
        label: 'sessions unknown key',
        patch: (input) => {
          input['sessions'] = { unexpectedSessionsKey: true }
        },
        key: 'unexpectedSessionsKey',
      },
      {
        label: 'security unknown key',
        patch: (input) => {
          input['security'] = { unexpectedSecurityKey: true }
        },
        key: 'unexpectedSecurityKey',
      },
      {
        label: 'outbound unknown key',
        patch: (input) => {
          input['outbound'] = {
            alexa: {},
            unexpectedOutboundKey: true,
          }
        },
        key: 'unexpectedOutboundKey',
      },
      {
        label: 'outbound.alexa unknown key',
        patch: (input) => {
          input['outbound'] = {
            alexa: { unexpectedOutboundAlexaKey: true },
          }
        },
        key: 'unexpectedOutboundAlexaKey',
      },
      {
        label: 'outbound.alexa.quietHours unknown key',
        patch: (input) => {
          input['outbound'] = {
            alexa: {
              quietHours: { unexpectedQuietHoursKey: true },
            },
          }
        },
        key: 'unexpectedQuietHoursKey',
      },
      {
        label: 'notifications unknown key',
        patch: (input) => {
          input['notifications'] = { unexpectedNotificationsKey: true }
        },
        key: 'unexpectedNotificationsKey',
      },
      {
        label: 'notifications.progress unknown key',
        patch: (input) => {
          input['notifications'] = {
            progress: { unexpectedNotificationProgressKey: true },
          }
        },
        key: 'unexpectedNotificationProgressKey',
      },
      {
        label: 'notifications.channels[] alexa-echo unknown key',
        patch: (input) => {
          input['notifications'] = {
            channels: [
              {
                id: 'echo',
                type: 'alexa-echo',
                unexpectedChannelKey: true,
              },
            ],
          }
        },
        key: 'unexpectedChannelKey',
      },
      {
        label: 'notifications.channels[] webhook unknown key',
        patch: (input) => {
          input['notifications'] = {
            channels: [
              {
                id: 'hook',
                type: 'webhook',
                url: 'https://example.test/hook',
                unexpectedChannelKey: true,
              },
            ],
          }
        },
        key: 'unexpectedChannelKey',
      },
    ]

    for (const { label, patch, key } of cases) {
      const input = baseConfigInput()
      patch(input)
      const error = configValidationFailure(input)
      expect(error.code, label).toBe('CONFIG_VALIDATION_FAILED')
      expect(error.message, label).toContain('Unrecognized key')
      expect(error.message, label).toContain(key)
    }
  })

  it('rejects unknown config keys through loadConfig', () => {
    const input = baseConfigInput()
    input['storage'] = { sqlitePath: '/tmp/other.db' }
    const path = writeConfig(input)
    try {
      loadConfig({ path, env: {} })
      expect.unreachable('expected unknown config keys to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as ConfigError).code).toBe('CONFIG_VALIDATION_FAILED')
      expect((error as ConfigError).message).toContain('sqlitePath')
    }
  })

  it('keeps extended notification channel schemas strict', () => {
    expect(
      AlexaEchoChannelConfigSchema.safeParse({
        id: 'echo',
        type: 'alexa-echo',
      }).success,
    ).toBe(true)
    expect(
      AlexaEchoChannelConfigSchema.safeParse({
        id: 'echo',
        type: 'alexa-echo',
        unexpected: true,
      }).success,
    ).toBe(false)
    expect(
      WebhookChannelConfigSchema.safeParse({
        id: 'hook',
        type: 'webhook',
        url: 'https://example.test/hook',
      }).success,
    ).toBe(true)
    expect(
      WebhookChannelConfigSchema.safeParse({
        id: 'hook',
        type: 'webhook',
        url: 'https://example.test/hook',
        unexpected: true,
      }).success,
    ).toBe(false)
    expect(
      NotificationsConfigSchema.safeParse({ progress: { unexpected: true } })
        .success,
    ).toBe(false)
    expect(
      AlexaPublishingConfigSchema.safeParse({ unexpected: true }).success,
    ).toBe(false)
    expect(
      InvocationNamesSchema.safeParse({ 'fr-FR': 'mon agent' }).success,
    ).toBe(false)
  })

  it('keeps agents.<id>.driverConfig open for driver-specific keys', () => {
    const input = baseConfigInput()
    const agents = input['agents'] as Record<string, Record<string, unknown>>
    ;(agents['claude'] as Record<string, unknown>)['driverConfig'] = {
      arbitraryDriverKey: true,
      nested: { allowed: [1, 2, 3] },
    }
    const config = parseConfig(input, {})
    expect(config.agents['claude']?.driverConfig).toEqual({
      arbitraryDriverKey: true,
      nested: { allowed: [1, 2, 3] },
    })
  })
})

describe('loadConfig', () => {
  it('loads a valid file and expands the DB home path', () => {
    const path = writeConfig(baseConfigInput())
    const config = loadConfig({ path, env: {} })
    expect(config.storage.dbPath.startsWith('~')).toBe(false)
    expect(
      config.storage.dbPath.endsWith(join('.any-agent-alexa', 'bridge.db')),
    ).toBe(true)
  })

  it('fails closed when the file is missing', () => {
    expect(() =>
      loadConfig({ path: join(tempDir(), 'missing.json'), env: {} }),
    ).toThrowError(ConfigError)
    try {
      loadConfig({ path: join(tempDir(), 'missing.json'), env: {} })
    } catch (error) {
      expect((error as ConfigError).code).toBe('CONFIG_NOT_FOUND')
    }
  })

  it('rejects devBypassSignature in production', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['devBypassSignature'] = true
    const path = writeConfig(input)
    try {
      loadConfig({ path, env: { NODE_ENV: 'production' } })
      expect.unreachable('expected production bypass to fail')
    } catch (error) {
      expect((error as ConfigError).code).toBe(
        'CONFIG_DEV_BYPASS_FORBIDDEN_IN_PROD',
      )
    }
  })

  it('allows devBypassSignature only outside production', () => {
    const input = baseConfigInput()
    ;(input['alexa'] as Record<string, unknown>)['devBypassSignature'] = true
    const path = writeConfig(input)
    const config = loadConfig({ path, env: {} })
    expect(config.alexa.devBypassSignature).toBe(true)
  })
})

describe('config paths', () => {
  it('resolves explicit > env > default', () => {
    expect(resolveConfigPath('/tmp/explicit.json', {})).toBe(
      '/tmp/explicit.json',
    )
    expect(
      resolveConfigPath(undefined, {
        ANY_AGENT_ALEXA_CONFIG: '/tmp/from-env.json',
      }),
    ).toBe('/tmp/from-env.json')
    expect(resolveConfigPath(undefined, {})).toBe(
      expandHome('~/.any-agent-alexa/config.json'),
    )
  })

  it('expands ~', () => {
    expect(expandHome('~')).not.toBe('~')
    expect(expandHome('~/foo')).not.toContain('~')
  })
})

describe('Phase 3 outbound and notification config', () => {
  it('disables outbound notifications by default', () => {
    const config = parseConfig(baseConfigInput(), {})
    expect(config.outbound.alexa).toEqual({
      enabled: false,
      provider: 'alexacli',
      binary: 'alexacli',
      timeoutMs: 15000,
      mode: 'speak',
      deviceMap: {},
      quietHours: {
        enabled: false,
        start: '23:00',
        end: '08:00',
        timezone: 'UTC',
      },
    })
    expect(config.notifications).toEqual({
      enabled: false,
      events: ['job.completed', 'job.failed', 'job.needs_approval'],
      includeResultText: true,
      maxSpokenChars: 300,
      progress: {
        enabled: false,
        minIntervalMs: 20000,
        onlyOnPhaseChange: true,
        maxUpdatesPerJob: 3,
      },
      channels: [],
    })
  })

  it('accepts a complete outbound and webhook notification config', () => {
    const input = baseConfigInput()
    input['outbound'] = {
      alexa: {
        enabled: true,
        provider: 'alexacli',
        binary: '/usr/local/bin/alexacli',
        timeoutMs: 20000,
        mode: 'speak',
        defaultDevice: 'Office',
        deviceMap: { 'amzn1.ask.device.test': 'Living Room' },
        quietHours: {
          enabled: true,
          start: '23:00',
          end: '07:30',
          timezone: 'Europe/Madrid',
        },
      },
    }
    input['notifications'] = {
      enabled: true,
      events: ['job.completed', 'job.failed'],
      includeResultText: true,
      maxSpokenChars: 240,
      channels: [
        { id: 'echo-default', type: 'alexa-echo', enabled: true },
        {
          id: 'ntfy',
          type: 'webhook',
          enabled: true,
          url: 'https://ntfy.sh/my-private-topic',
          format: 'text',
          headers: { Priority: 'default' },
          timeoutMs: 4000,
          maxRetries: 2,
          includeRawResult: false,
        },
      ],
    }
    const config = parseConfig(input, {})
    expect(config.outbound.alexa.deviceMap['amzn1.ask.device.test']).toBe(
      'Living Room',
    )
    expect(config.outbound.alexa.quietHours.timezone).toBe('Europe/Madrid')
    expect(config.notifications.channels).toHaveLength(2)
    expect(config.notifications.channels[1]).toMatchObject({
      id: 'ntfy',
      type: 'webhook',
      format: 'text',
      maxRetries: 2,
    })
  })

  it('accepts announce mode without a default device', () => {
    const input = baseConfigInput()
    input['outbound'] = {
      alexa: { enabled: true, mode: 'announce' },
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(true)
  })

  it.each([
    ['unsupported provider', { provider: 'native' }],
    ['timeout below the floor', { timeoutMs: 500 }],
    ['unsupported mode', { mode: 'shout' }],
    ['enabled speak without any target', { enabled: true }],
  ])('fails closed for %s', (_label, patch) => {
    const input = baseConfigInput()
    input['outbound'] = { alexa: { mode: 'speak', ...patch } }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it.each([
    ['23:5', '08:00'],
    ['24:00', '08:00'],
    ['23:00', '8:00'],
    ['23:60', '08:00'],
  ])('rejects invalid quiet-hours times %s → %s', (start, end) => {
    const input = baseConfigInput()
    input['outbound'] = {
      alexa: { mode: 'announce', quietHours: { start, end } },
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it('rejects an invalid IANA timezone', () => {
    const input = baseConfigInput()
    input['outbound'] = {
      alexa: {
        mode: 'announce',
        quietHours: { timezone: 'Mars/Olympus' },
      },
    }
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(
        result.error.issues.some((issue) =>
          issue.message.includes('IANA timezone'),
        ),
      ).toBe(true)
    }
  })

  it('rejects duplicate notification channel ids', () => {
    const input = baseConfigInput()
    input['notifications'] = {
      enabled: true,
      channels: [
        {
          id: 'duplicate',
          type: 'webhook',
          url: 'https://example.test/hook',
        },
        {
          id: 'duplicate',
          type: 'webhook',
          url: 'https://example.test/other',
        },
      ],
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it.each([
    ['ftp url', 'ftp://example.test/hook'],
    ['embedded credentials', 'https://user:pass@example.test/hook'],
    ['relative url', '/hook'],
  ])('rejects a %s webhook', (_label, url) => {
    const input = baseConfigInput()
    input['notifications'] = {
      enabled: true,
      channels: [{ id: 'hook', type: 'webhook', url }],
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(false)
  })

  it('rejects notification bounds and empty event lists', () => {
    const tooSmall = baseConfigInput()
    tooSmall['notifications'] = { maxSpokenChars: 50 }
    expect(BridgeConfigSchema.safeParse(tooSmall).success).toBe(false)

    const emptyEvents = baseConfigInput()
    emptyEvents['notifications'] = { events: [] }
    expect(BridgeConfigSchema.safeParse(emptyEvents).success).toBe(false)
  })

  it('fails closed when an enabled echo channel has outbound disabled', () => {
    const input = baseConfigInput()
    input['notifications'] = {
      enabled: true,
      channels: [{ id: 'echo', type: 'alexa-echo', enabled: true }],
    }
    const result = BridgeConfigSchema.safeParse(input)
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual([
        'notifications',
        'channels',
      ])
    }
  })

  it('allows a disabled echo channel while outbound is disabled', () => {
    const input = baseConfigInput()
    input['notifications'] = {
      enabled: true,
      channels: [{ id: 'echo', type: 'alexa-echo', enabled: false }],
    }
    expect(BridgeConfigSchema.safeParse(input).success).toBe(true)
  })
})
