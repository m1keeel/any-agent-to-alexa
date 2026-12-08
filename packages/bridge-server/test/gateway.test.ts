import { describe, expect, it } from 'vitest'
import {
  SqliteStore,
  parseConfig,
  type BridgeConfig,
} from '@any-agent-alexa/core'
import { createBridgeRuntime } from '../src/index.js'

function makeConfig(
  driverConfig: Record<string, unknown> = {},
  options: { outboundAlexa?: boolean; webhook?: boolean } = {},
): BridgeConfig {
  return parseConfig(
    {
      version: 1,
      server: { host: '127.0.0.1', port: 3456 },
      localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
      alexa: {
        applicationId: 'amzn1.ask.skill.test',
        allowedUserIds: ['amzn1.ask.account.test'],
        defaultLocale: 'en-US',
      },
      storage: { dbPath: ':memory:' },
      defaults: { agentId: 'claude', securityMode: 'read-only' },
      ...(options.outboundAlexa === true
        ? { outbound: { alexa: { enabled: true, mode: 'announce' } } }
        : {}),
      ...(options.webhook === true
        ? {
            notifications: {
              enabled: true,
              channels: [
                {
                  id: 'hook',
                  type: 'webhook',
                  url: 'https://example.test/hook',
                },
              ],
            },
          }
        : {}),
      agents: {
        claude: {
          driver: 'generic-cli',
          displayName: 'Claude',
          aliases: ['claude'],
          enabled: true,
          driverConfig: {
            command: 'echo',
            argsTemplate: ['{{prompt}}'],
            ...driverConfig,
          },
        },
      },
      workspaces: {},
    },
    {},
  )
}

describe('createBridgeRuntime', () => {
  it('wires core, drivers, skill and verifier', async () => {
    const config = makeConfig()
    const runtime = createBridgeRuntime(config)
    try {
      expect(runtime.config).toBe(config)
      expect(runtime.store.ping()).toBe(true)
      expect(runtime.registry.registeredKinds()).toContain('generic-cli')
      expect(runtime.resolver).toBeDefined()
      expect(runtime.jobManager).toBeDefined()
      expect(typeof runtime.skill.invoke).toBe('function')
      expect(typeof runtime.verifier.verify).toBe('function')
      expect(runtime.outboundAlexa).toBeNull()
      expect(runtime.notificationDispatcher).toBeNull()
    } finally {
      await runtime.jobManager.shutdown()
      runtime.store.close()
    }
  })

  it('wires the alexacli provider and notification dispatcher when enabled', async () => {
    const config = makeConfig({}, { outboundAlexa: true, webhook: true })
    const runtime = createBridgeRuntime(config)
    try {
      expect(runtime.outboundAlexa?.kind).toBe('alexacli')
      expect(runtime.notificationDispatcher).not.toBeNull()
      expect(runtime.notificationDispatcher?.enabled).toBe(true)
    } finally {
      await runtime.jobManager.shutdown()
      runtime.store.close()
    }
  })

  it('supports webhook-only notifications without outbound Alexa', async () => {
    const config = makeConfig({}, { webhook: true })
    const runtime = createBridgeRuntime(config)
    try {
      expect(runtime.outboundAlexa).toBeNull()
      expect(runtime.notificationDispatcher).not.toBeNull()
    } finally {
      await runtime.jobManager.shutdown()
      runtime.store.close()
    }
  })

  it('uses an injected store and validates enabled driver configs', () => {
    const config = makeConfig()
    const store = new SqliteStore(':memory:')
    try {
      const runtime = createBridgeRuntime(config, { store })
      expect(runtime.store).toBe(store)
    } finally {
      store.close()
    }
  })

  it('rejects an invalid enabled driver config at startup', () => {
    const config = makeConfig({ argsTemplate: ['no-prompt-placeholder'] })
    expect(() => createBridgeRuntime(config)).toThrowError(
      /Invalid configuration for agent "claude"/,
    )
  })
})
