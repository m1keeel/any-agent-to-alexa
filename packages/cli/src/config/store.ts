import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ConfigError,
  parseConfig,
  resolveConfigPath,
  type BridgeConfig,
} from '@any-agent-alexa/core'

export interface LoadedConfigFile {
  path: string
  exists: boolean
  rawText: string
  raw: Record<string, unknown>
  sha256: string
}

export interface ConfigUpdateResult {
  config: BridgeConfig
  changed: boolean
  backupPath?: string
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function assertNotSymlink(path: string, label: string): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw new ConfigError(
      `${label.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_INSPECT_FAILED`,
      `Cannot inspect ${label} at ${path}: ${(error as Error).message}`,
    )
  }
  if (stat.isSymbolicLink()) {
    throw new ConfigError(
      `${label.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_SYMLINK_REFUSED`,
      `Refusing to use a symbolic link for the ${label}: ${path}`,
    )
  }
}

export interface ConfigStoreOptions {
  configPath?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Centralized config access for setup and typed management commands. It never
 * rebuilds a config from a small subset; callers mutate the loaded raw object
 * and validate the complete candidate before publishing.
 */
export class ConfigStore {
  readonly path: string

  constructor(options: ConfigStoreOptions = {}) {
    this.path = resolve(
      resolveConfigPath(options.configPath, options.env ?? process.env),
    )
  }

  exists(): boolean {
    return existsSync(this.path)
  }

  load(): LoadedConfigFile {
    assertNotSymlink(this.path, 'config')
    if (!existsSync(this.path)) {
      return {
        path: this.path,
        exists: false,
        rawText: '',
        raw: {},
        sha256: '',
      }
    }

    let rawText: string
    try {
      rawText = readFileSync(this.path, 'utf8')
    } catch (error) {
      throw new ConfigError(
        'CONFIG_READ_FAILED',
        `Cannot read config at ${this.path}: ${(error as Error).message}`,
      )
    }
    return {
      path: this.path,
      exists: true,
      rawText,
      raw: this.parseObject(rawText),
      sha256: sha256Text(rawText),
    }
  }

  loadValidated(): { loaded: LoadedConfigFile; config: BridgeConfig } {
    const loaded = this.load()
    if (!loaded.exists) {
      throw new ConfigError(
        'CONFIG_NOT_FOUND',
        `Config file not found at ${this.path}. Run 'aata setup' first.`,
      )
    }
    return { loaded, config: this.validate(loaded.raw) }
  }

  validate(raw: Record<string, unknown>): BridgeConfig {
    return parseConfig(raw)
  }

  serialize(raw: Record<string, unknown>): string {
    return `${JSON.stringify(raw, null, 2)}\n`
  }

  sha256(text: string): string {
    return sha256Text(text)
  }

  private parseObject(rawText: string): Record<string, unknown> {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (error) {
      throw new ConfigError(
        'CONFIG_INVALID_JSON',
        `Config at ${this.path} is not valid JSON: ${(error as Error).message}`,
      )
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      throw new ConfigError(
        'CONFIG_INVALID_JSON',
        `Config at ${this.path} must be a JSON object`,
      )
    }
    return parsed as Record<string, unknown>
  }
}
