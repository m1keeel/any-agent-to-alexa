import {
  DriverError,
  type AgentDriver,
  type DriverRegistryPort,
} from '@any-agent-alexa/core'
import type { ZodType } from 'zod'
import { AcpConfigSchema, AcpDriver } from './acp/index.js'
import {
  AntigravityConfigSchema,
  AntigravityDriver,
} from './antigravity/index.js'
import {
  ClaudeCodeConfigSchema,
  ClaudeCodeDriver,
} from './claude-code/index.js'
import { CodexConfigSchema, CodexDriver } from './codex/index.js'
import {
  GenericCliConfigSchema,
  GenericCliDriver,
} from './generic-cli/index.js'
import { HermesConfigSchema, HermesDriver } from './hermes/index.js'
import { HttpAgentConfigSchema, HttpAgentDriver } from './http-agent/index.js'
import { OpenCodeConfigSchema, OpenCodeDriver } from './opencode/index.js'

export const DRIVER_KINDS = [
  'claude-code',
  'acp',
  'opencode',
  'generic-cli',
  'codex',
  'hermes',
  'antigravity',
  'http-agent',
] as const
export type DriverKind = (typeof DRIVER_KINDS)[number]

const CONFIG_SCHEMAS: Record<DriverKind, ZodType> = {
  'claude-code': ClaudeCodeConfigSchema,
  acp: AcpConfigSchema,
  opencode: OpenCodeConfigSchema,
  'generic-cli': GenericCliConfigSchema,
  codex: CodexConfigSchema,
  hermes: HermesConfigSchema,
  antigravity: AntigravityConfigSchema,
  'http-agent': HttpAgentConfigSchema,
}

/**
 * Registry of all drivers. `generic-cli` capabilities depend on its config
 * (resume support), so a configured instance is returned when config is passed.
 */
export class DriverRegistry implements DriverRegistryPort {
  private readonly drivers = new Map<string, AgentDriver>()

  constructor() {
    this.register(new ClaudeCodeDriver())
    this.register(new AcpDriver())
    this.register(new OpenCodeDriver())
    this.register(new GenericCliDriver())
    this.register(new CodexDriver())
    this.register(new HermesDriver())
    this.register(new AntigravityDriver())
    this.register(new HttpAgentDriver())
  }

  register(driver: AgentDriver): void {
    this.drivers.set(driver.kind, driver)
  }

  getDriver(
    kind: string,
    config?: Record<string, unknown>,
  ): AgentDriver | undefined {
    if (kind === 'generic-cli' && config !== undefined) {
      return new GenericCliDriver({ config })
    }
    return this.drivers.get(kind)
  }

  registeredKinds(): string[] {
    return [...this.drivers.keys()]
  }

  async disposeSession(externalSessionId: string): Promise<void> {
    for (const driver of this.drivers.values()) {
      await driver.disposeSession?.(externalSessionId).catch(() => undefined)
    }
  }

  async shutdown(): Promise<void> {
    for (const driver of this.drivers.values()) {
      await driver.shutdown?.().catch(() => undefined)
    }
  }

  /**
   * Validates a driver config with its driver-specific Zod schema and returns
   * the normalized config (defaults applied). Throws `DRIVER_CONFIG_INVALID`.
   */
  validateDriverConfig(
    kind: string,
    config: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!(kind in CONFIG_SCHEMAS)) {
      throw new DriverError(
        'DRIVER_NOT_FOUND',
        `Driver "${kind}" is not registered`,
      )
    }
    const schema = CONFIG_SCHEMAS[kind as DriverKind]
    const result = schema.safeParse(config)
    if (!result.success) {
      throw new DriverError(
        'DRIVER_CONFIG_INVALID',
        `Invalid "${kind}" driverConfig: ${result.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          )
          .join('; ')}`,
      )
    }
    return result.data as Record<string, unknown>
  }
}

export function createDefaultRegistry(): DriverRegistry {
  return new DriverRegistry()
}
