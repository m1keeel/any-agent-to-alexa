import type {
  AlexaOutboundProvider,
  BridgeConfig,
  NotificationChannel,
} from '@any-agent-alexa/core'
import {
  AgentWorkspaceResolver,
  AlexacliOutboundProvider,
  EchoNotificationChannel,
  JobManager,
  NotificationDispatcher,
  SqliteStore,
  WebhookNotificationChannel,
} from '@any-agent-alexa/core'
import {
  createDefaultRegistry,
  type DriverRegistry,
} from '@any-agent-alexa/drivers'
import {
  AskSdkAlexaVerifier,
  createBridgeSkill,
  type AlexaSkill,
} from '@any-agent-alexa/alexa-skill'

export interface BridgeRuntime {
  config: BridgeConfig
  store: SqliteStore
  registry: DriverRegistry
  resolver: AgentWorkspaceResolver
  jobManager: JobManager
  skill: AlexaSkill
  verifier: AskSdkAlexaVerifier
  outboundAlexa: AlexaOutboundProvider | null
  notificationDispatcher: NotificationDispatcher | null
}

export interface CreateBridgeRuntimeOptions {
  store?: SqliteStore
  registry?: DriverRegistry
  verifier?: AskSdkAlexaVerifier
  skill?: AlexaSkill
}

export function createBridgeRuntime(
  config: BridgeConfig,
  options: CreateBridgeRuntimeOptions = {},
): BridgeRuntime {
  const registry = options.registry ?? createDefaultRegistry()

  for (const [agentId, agent] of Object.entries(config.agents)) {
    if (!agent.enabled) {
      continue
    }
    try {
      registry.validateDriverConfig(agent.driver, agent.driverConfig)
    } catch (error) {
      throw new Error(
        `Invalid configuration for agent "${agentId}" (${agent.driver}): ${(error as Error).message}`,
      )
    }
  }

  const store = options.store ?? new SqliteStore(config.storage.dbPath)
  const resolver = new AgentWorkspaceResolver(config, store)
  const outboundAlexa = config.outbound.alexa.enabled
    ? new AlexacliOutboundProvider({
        binary: config.outbound.alexa.binary,
        timeoutMs: config.outbound.alexa.timeoutMs,
      })
    : null

  const channels: NotificationChannel[] = []
  if (config.notifications.enabled) {
    for (const channel of config.notifications.channels) {
      if (!channel.enabled) {
        continue
      }
      if (channel.type === 'webhook') {
        channels.push(
          new WebhookNotificationChannel({
            config: channel,
            events: channel.events ?? config.notifications.events,
          }),
        )
      } else if (outboundAlexa !== null) {
        channels.push(
          new EchoNotificationChannel({
            provider: outboundAlexa,
            outbound: config.outbound.alexa,
            notifications: config.notifications,
            channel,
          }),
        )
      }
    }
  }
  const notificationDispatcher =
    config.notifications.enabled && channels.length > 0
      ? new NotificationDispatcher({
          notifications: config.notifications,
          channels,
          store,
        })
      : null

  const jobManager = new JobManager({
    config,
    store,
    resolver,
    registry,
    ...(notificationDispatcher !== null
      ? { notifications: notificationDispatcher }
      : {}),
  })
  const skill =
    options.skill ??
    createBridgeSkill(jobManager, {
      defaultLocale: config.alexa.defaultLocale,
      dialogStyle: config.voice.dialogStyle,
      progressiveResponse: config.alexa.progressiveResponse,
    })
  const verifier =
    options.verifier ??
    new AskSdkAlexaVerifier({
      applicationId: config.alexa.applicationId,
      allowedUserIds: config.alexa.allowedUserIds,
      devBypassSignature: config.alexa.devBypassSignature,
    })

  return {
    config,
    store,
    registry,
    resolver,
    jobManager,
    skill,
    verifier,
    outboundAlexa,
    notificationDispatcher,
  }
}
