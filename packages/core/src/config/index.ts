import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { SupportedLocale } from '../contracts/index.js'
import { ConfigError } from '../errors.js'
import {
  AlexaEndpointUrlSchema,
  AlexaPublishingConfigSchema,
  AlexaSslCertificateTypeSchema,
  InvocationNamesSchema,
  SupportedLocaleListSchema,
  SupportedLocaleSchema,
} from './alexa.js'

export {
  AlexaEndpointUrlSchema,
  AlexaPublishingConfigSchema,
  AlexaSslCertificateTypeSchema,
  InvocationNameSchema,
  InvocationNamesSchema,
  PLATFORM_RESERVED_WORDS,
  SupportedLocaleListSchema,
  SupportedLocaleSchema,
  defaultInvocationName,
  enabledLocalesOf,
  invocationNameOf,
  normalizeAlexaEndpointUrl,
  normalizeInvocationName,
  validateInvocationName,
  validateInvocationNameForLocale,
  type AlexaPublishingConfig,
  type AlexaSslCertificateType,
} from './alexa.js'

export const SecurityModeSchema = z.enum(['read-only', 'confirm-write', 'auto'])

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

export const DriverKindSchema = z.enum([
  'acp',
  'claude-code',
  'opencode',
  'generic-cli',
  'codex',
  'hermes',
  'antigravity',
  'http-agent',
])

export const AgentConfigSchema = z.strictObject({
  driver: DriverKindSchema,
  displayName: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  securityMode: SecurityModeSchema.optional(),
  enabled: z.boolean().default(true),
  driverConfig: z.record(z.string(), z.unknown()).default({}),
})

export const WorkspaceConfigSchema = z.strictObject({
  path: z.string().min(1),
  displayName: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  defaultAgentId: z.string().optional(),
  securityModeOverrides: z.record(z.string(), SecurityModeSchema).default({}),
})

const ServerConfigSchema = z.strictObject({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(3456),
})

const LocalApiConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  host: z
    .string()
    .default('127.0.0.1')
    .refine((host) => LOOPBACK_HOSTS.has(host), {
      message:
        'localApi.host must be a loopback address (127.0.0.1, ::1 or localhost)',
    }),
  port: z.number().int().min(1).max(65535).default(3457),
  token: z.string().min(16).optional(),
})

export const ProgressiveResponseConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  delayMs: z.number().int().min(300).max(4000).default(1200),
  timeoutMs: z.number().int().min(300).max(3000).default(1500),
  maxDirectives: z.number().int().min(1).max(3).default(2),
  minUpdateIntervalMs: z.number().int().min(100).max(6000).default(2400),
})

/** 24-hour `HH:MM`, e.g. `23:00`. */
export const HH_MM_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

function isValidIanaTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

export const QuietHoursConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    start: z
      .string()
      .regex(HH_MM_PATTERN, 'quietHours.start must use HH:MM (24-hour)')
      .default('23:00'),
    end: z
      .string()
      .regex(HH_MM_PATTERN, 'quietHours.end must use HH:MM (24-hour)')
      .default('08:00'),
    timezone: z.string().min(1).default('UTC'),
  })
  .superRefine((quietHours, ctx) => {
    if (!isValidIanaTimezone(quietHours.timezone)) {
      ctx.addIssue({
        code: 'custom',
        path: ['timezone'],
        message: `quietHours.timezone "${quietHours.timezone}" is not a valid IANA timezone`,
      })
    }
  })

export const OutboundAlexaConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    provider: z.enum(['alexacli']).default('alexacli'),
    binary: z.string().min(1).default('alexacli'),
    timeoutMs: z.number().int().min(1000).max(60000).default(15000),
    mode: z.enum(['speak', 'announce']).default('speak'),
    defaultDevice: z.string().min(1).optional(),
    deviceMap: z.record(z.string().min(1), z.string().min(1)).default({}),
    quietHours: QuietHoursConfigSchema.prefault({}),
  })
  .superRefine((outbound, ctx) => {
    if (
      outbound.enabled &&
      outbound.mode === 'speak' &&
      outbound.defaultDevice === undefined &&
      Object.keys(outbound.deviceMap).length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultDevice'],
        message:
          'outbound.alexa requires defaultDevice, a deviceMap entry, or mode "announce" when enabled with mode "speak" (fail-closed)',
      })
    }
  })

export const OutboundConfigSchema = z
  .strictObject({
    alexa: OutboundAlexaConfigSchema.prefault({}),
  })
  .prefault({})

export const NotificationEventTypeSchema = z.enum([
  'job.completed',
  'job.failed',
  'job.needs_approval',
  'job.progress',
])

const NotificationEventsSchema = z.array(NotificationEventTypeSchema).min(1)

const NotificationChannelBaseSchema = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  events: NotificationEventsSchema.optional(),
})

export const AlexaEchoChannelConfigSchema =
  NotificationChannelBaseSchema.extend({
    type: z.literal('alexa-echo'),
    mode: z.enum(['speak', 'announce']).optional(),
    defaultDevice: z.string().min(1).optional(),
    quietHours: QuietHoursConfigSchema.optional(),
  })

export const WebhookChannelConfigSchema = NotificationChannelBaseSchema.extend({
  type: z.literal('webhook'),
  url: z.url().superRefine((value, ctx) => {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'webhook.url must be a valid HTTP or HTTPS URL',
      })
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        message: 'webhook.url must use http: or https:',
      })
    }
    if (parsed.username !== '' || parsed.password !== '') {
      ctx.addIssue({
        code: 'custom',
        message: 'webhook.url must not embed credentials',
      })
    }
  }),
  format: z.enum(['json', 'text']).default('json'),
  secret: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(15000).default(5000),
  maxRetries: z.number().int().min(0).max(2).default(1),
  includeRawResult: z.boolean().default(false),
})

export const NotificationChannelConfigSchema = z.discriminatedUnion('type', [
  AlexaEchoChannelConfigSchema,
  WebhookChannelConfigSchema,
])

export const NotificationsConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    events: NotificationEventsSchema.default([
      'job.completed',
      'job.failed',
      'job.needs_approval',
    ]),
    includeResultText: z.boolean().default(true),
    maxSpokenChars: z.number().int().min(80).max(500).default(300),
    progress: z
      .strictObject({
        enabled: z.boolean().default(false),
        minIntervalMs: z.number().int().min(5000).max(120000).default(20000),
        onlyOnPhaseChange: z.boolean().default(true),
        maxUpdatesPerJob: z.number().int().min(1).max(10).default(3),
      })
      .prefault({}),
    channels: z.array(NotificationChannelConfigSchema).default([]),
  })
  .superRefine((notifications, ctx) => {
    const seen = new Set<string>()
    notifications.channels.forEach((channel, index) => {
      if (seen.has(channel.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['channels', index, 'id'],
          message: `notifications.channels id "${channel.id}" must be unique`,
        })
      }
      seen.add(channel.id)
    })
  })

export const SecurityConfigSchema = z
  .strictObject({
    /** Hex-encoded scrypt hash of the verbal PIN. */
    pinHash: z
      .string()
      .regex(/^[0-9a-f]{64,128}$/i)
      .optional(),
    /** Hex-encoded 16-byte random salt used with scryptSync. */
    pinSalt: z
      .string()
      .regex(/^[0-9a-f]{32,64}$/i)
      .optional(),
    approvalTtlMs: z.number().int().min(30000).max(900000).default(180000),
    maxPinAttempts: z.number().int().min(1).max(10).default(3),
    lockoutDurationMs: z.number().int().min(30000).max(3600000).default(300000),
  })
  .superRefine((security, ctx) => {
    if ((security.pinHash === undefined) !== (security.pinSalt === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['pinHash'],
        message:
          'security.pinHash and security.pinSalt must either both be set or both be omitted',
      })
    }
  })

export const LlmSummarizerConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  baseUrl: z.url().default('https://api.openai.com/v1'),
  /** Direct key; falls back to `apiKeyEnv` when omitted. */
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).default('OPENAI_API_KEY'),
  model: z.string().min(1).default('gpt-4o-mini'),
  timeoutMs: z.number().int().min(300).max(4000).default(1500),
  minCharsForLlm: z.number().int().min(50).max(2000).default(240),
})

export const AlexaConfigSchema = z
  .strictObject({
    applicationId: z
      .string()
      .trim()
      .min(1, 'alexa.applicationId must not be empty (fail-closed)'),
    allowedUserIds: z
      .array(
        z.string().trim().min(1, 'allowedUserIds entries must not be empty'),
      )
      .min(
        1,
        'alexa.allowedUserIds must contain at least one user id (fail-closed)',
      ),
    defaultLocale: SupportedLocaleSchema.default('es-ES'),
    /** When omitted, `defaultLocale` is the only enabled locale. */
    enabledLocales: SupportedLocaleListSchema.optional(),
    invocationNames: InvocationNamesSchema,
    endpointUrl: AlexaEndpointUrlSchema.optional(),
    sslCertificateType: AlexaSslCertificateTypeSchema.default('Wildcard'),
    publishing: AlexaPublishingConfigSchema.optional(),
    syncBudgetMs: z.number().int().min(1000).max(6500).default(5000),
    devBypassSignature: z.boolean().default(false),
    progressiveResponse: ProgressiveResponseConfigSchema.prefault({}),
  })
  .superRefine((alexa, ctx) => {
    if (alexa.applicationId.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['applicationId'],
        message: 'alexa.applicationId must not be empty (fail-closed)',
      })
    }

    const enabled = alexa.enabledLocales ?? [alexa.defaultLocale]
    if (!enabled.includes(alexa.defaultLocale)) {
      ctx.addIssue({
        code: 'custom',
        path: ['enabledLocales'],
        message: 'alexa.enabledLocales must contain alexa.defaultLocale',
      })
    }

    for (const locale of Object.keys(alexa.invocationNames)) {
      if (!enabled.includes(locale as SupportedLocale)) {
        ctx.addIssue({
          code: 'custom',
          path: ['invocationNames', locale],
          message: `alexa.invocationNames.${locale} is not enabled in alexa.enabledLocales`,
        })
      }
    }
  })

const StorageConfigSchema = z.strictObject({
  dbPath: z.string().min(1).default('~/.any-agent-alexa/bridge.db'),
})

const DefaultsConfigSchema = z.strictObject({
  agentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  securityMode: SecurityModeSchema.default('read-only'),
  jobTimeoutMs: z.number().int().min(5000).max(1800000).default(300000),
})

const VoiceConfigSchema = z.strictObject({
  maxSpokenChars: z.number().int().min(100).max(2000).default(600),
  maxSentences: z.number().int().min(1).max(10).default(3),
  includePromptHint: z.boolean().default(true),
  dialogStyle: z.enum(['live', 'guided']).default('live'),
  progressDetail: z.enum(['off', 'general', 'smart']).default('smart'),
  llmSummarizer: LlmSummarizerConfigSchema.prefault({}),
})

export const SESSIONS_TTL_MAX_MS = 30 * 24 * 60 * 60 * 1000

export const SessionsConfigSchema = z.strictObject({
  /**
   * Clears the user's stored agent sessions on `LaunchRequest` when no active
   * job is in flight. Defaults to `false` so re-opening the skill continues
   * the current conversation unless `NewConversationIntent` is invoked.
   */
  resetOnLaunch: z.boolean().default(false),
  /**
   * Maximum inactivity for a stored agent session, in milliseconds.
   * `0` disables expiry. Checked lazily when a job resolves its session.
   */
  ttlMs: z.number().int().min(0).max(SESSIONS_TTL_MAX_MS).default(0),
})

export const BridgeConfigSchema = z
  .strictObject({
    version: z.literal(1),
    server: ServerConfigSchema.prefault({}),
    localApi: LocalApiConfigSchema.prefault({}),
    alexa: AlexaConfigSchema,
    storage: StorageConfigSchema.prefault({}),
    defaults: DefaultsConfigSchema.prefault({}),
    voice: VoiceConfigSchema.prefault({}),
    sessions: SessionsConfigSchema.prefault({}),
    security: SecurityConfigSchema.prefault({}),
    outbound: OutboundConfigSchema,
    notifications: NotificationsConfigSchema.prefault({}),
    agents: z.record(z.string(), AgentConfigSchema),
    workspaces: z.record(z.string(), WorkspaceConfigSchema).default({}),
  })
  .superRefine((config, ctx) => {
    if (config.localApi.port === config.server.port) {
      ctx.addIssue({
        code: 'custom',
        path: ['localApi', 'port'],
        message:
          'localApi.port must differ from server.port (listener isolation)',
      })
    }

    if (
      config.defaults.agentId !== undefined &&
      !(config.defaults.agentId in config.agents)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaults', 'agentId'],
        message: `defaults.agentId "${config.defaults.agentId}" is not defined in agents`,
      })
    }

    if (
      config.defaults.workspaceId !== undefined &&
      !(config.defaults.workspaceId in config.workspaces)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaults', 'workspaceId'],
        message: `defaults.workspaceId "${config.defaults.workspaceId}" is not defined in workspaces`,
      })
    }

    for (const [workspaceId, workspace] of Object.entries(config.workspaces)) {
      if (
        workspace.defaultAgentId !== undefined &&
        !(workspace.defaultAgentId in config.agents)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['workspaces', workspaceId, 'defaultAgentId'],
          message: `workspace "${workspaceId}" references unknown agent "${workspace.defaultAgentId}"`,
        })
      }
      for (const agentId of Object.keys(workspace.securityModeOverrides)) {
        if (!(agentId in config.agents)) {
          ctx.addIssue({
            code: 'custom',
            path: ['workspaces', workspaceId, 'securityModeOverrides', agentId],
            message: `workspace "${workspaceId}" securityModeOverrides references unknown agent "${agentId}"`,
          })
        }
      }
    }

    if (
      config.notifications.enabled &&
      !config.outbound.alexa.enabled &&
      config.notifications.channels.some(
        (channel) => channel.type === 'alexa-echo' && channel.enabled,
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['notifications', 'channels'],
        message:
          'notifications.enabled with an enabled alexa-echo channel requires outbound.alexa.enabled (fail-closed)',
      })
    }
  })

export type BridgeConfig = z.infer<typeof BridgeConfigSchema>
export type AgentConfig = z.infer<typeof AgentConfigSchema>
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>
export type AlexaConfig = z.infer<typeof AlexaConfigSchema>
export type SessionsConfig = z.infer<typeof SessionsConfigSchema>
export type SecurityConfig = z.infer<typeof SecurityConfigSchema>
export type ProgressiveResponseConfig = z.infer<
  typeof ProgressiveResponseConfigSchema
>
export type LlmSummarizerConfig = z.infer<typeof LlmSummarizerConfigSchema>
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>
export type QuietHoursConfig = z.infer<typeof QuietHoursConfigSchema>
export type OutboundAlexaConfig = z.infer<typeof OutboundAlexaConfigSchema>
export type OutboundConfig = z.infer<typeof OutboundConfigSchema>
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>
export type NotificationChannelConfig = z.infer<
  typeof NotificationChannelConfigSchema
>
export type AlexaEchoChannelConfig = z.infer<
  typeof AlexaEchoChannelConfigSchema
>
export type WebhookChannelConfig = z.infer<typeof WebhookChannelConfigSchema>
export type NotificationEventTypeConfig = z.infer<
  typeof NotificationEventTypeSchema
>

export const DEFAULT_CONFIG_PATH = '~/.any-agent-alexa/config.json'

export function expandHome(input: string): string {
  if (input === '~') {
    return homedir()
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(homedir(), input.slice(2))
  }
  return input
}

/**
 * Config path resolution order:
 * 1. explicit path argument, 2. ANY_AGENT_ALEXA_CONFIG, 3. ~/.any-agent-alexa/config.json
 */
export function resolveConfigPath(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitPath !== undefined && explicitPath.trim() !== '') {
    return expandHome(explicitPath)
  }
  const fromEnv = env['ANY_AGENT_ALEXA_CONFIG']
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return expandHome(fromEnv)
  }
  return expandHome(DEFAULT_CONFIG_PATH)
}

export interface LoadConfigOptions {
  path?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Loads and strictly validates `~/.any-agent-alexa/config.json`.
 * Fails closed: a missing or invalid config never falls back to permissive
 * defaults that would allow unlisted Alexa users.
 */
export function loadConfig(options: LoadConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env
  const configPath = resolveConfigPath(options.path, env)

  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new ConfigError(
        'CONFIG_NOT_FOUND',
        `Configuration file not found at ${configPath}. Run "aata setup" first.`,
      )
    }
    throw new ConfigError(
      'CONFIG_READ_FAILED',
      `Unable to read configuration file at ${configPath}: ${(error as Error).message}`,
    )
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    throw new ConfigError(
      'CONFIG_INVALID_JSON',
      `Configuration file at ${configPath} is not valid JSON: ${(error as Error).message}`,
    )
  }

  const result = BridgeConfigSchema.safeParse(parsedJson)
  if (!result.success) {
    throw new ConfigError(
      'CONFIG_VALIDATION_FAILED',
      `Configuration at ${configPath} is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    )
  }

  const config = result.data

  if (env['NODE_ENV'] === 'production' && config.alexa.devBypassSignature) {
    throw new ConfigError(
      'CONFIG_DEV_BYPASS_FORBIDDEN_IN_PROD',
      'alexa.devBypassSignature must be false when NODE_ENV=production (fail-closed).',
    )
  }

  config.storage.dbPath = expandHome(config.storage.dbPath)
  return config
}

export function parseConfig(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): BridgeConfig {
  const result = BridgeConfigSchema.safeParse(input)
  if (!result.success) {
    throw new ConfigError(
      'CONFIG_VALIDATION_FAILED',
      result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  const config = result.data
  if (env['NODE_ENV'] === 'production' && config.alexa.devBypassSignature) {
    throw new ConfigError(
      'CONFIG_DEV_BYPASS_FORBIDDEN_IN_PROD',
      'alexa.devBypassSignature must be false when NODE_ENV=production (fail-closed).',
    )
  }
  config.storage.dbPath = expandHome(config.storage.dbPath)
  return config
}
