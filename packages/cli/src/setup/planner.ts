import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  enabledLocalesOf,
  type AlexaSslCertificateType,
  type BridgeConfig,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  buildSkillPackageFiles,
  type SkillPackageSettings,
} from '@any-agent-alexa/alexa-skill'

export type JsonRecord = Record<string, unknown>

export function cloneRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function recordOrEmpty(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? cloneRecord(value as JsonRecord)
    : {}
}

export function baseDraft(configPath: string): JsonRecord {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 3456 },
    localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
    alexa: {
      defaultLocale: 'es-ES',
      enabledLocales: ['es-ES'],
      invocationNames: {},
      syncBudgetMs: 5000,
      devBypassSignature: false,
    },
    storage: { dbPath: join(dirname(configPath), 'bridge.db') },
    defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
    agents: {},
    workspaces: {},
  }
}

export function ensureDraftShape(
  raw: JsonRecord | undefined,
  configPath: string,
): JsonRecord {
  const draft = raw !== undefined ? cloneRecord(raw) : baseDraft(configPath)
  draft['version'] = 1
  draft['server'] = recordOrEmpty(draft['server'])
  draft['localApi'] = recordOrEmpty(draft['localApi'])
  draft['alexa'] = recordOrEmpty(draft['alexa'])
  draft['storage'] = recordOrEmpty(draft['storage'])
  draft['defaults'] = recordOrEmpty(draft['defaults'])
  draft['agents'] = recordOrEmpty(draft['agents'])
  draft['workspaces'] = recordOrEmpty(draft['workspaces'])

  const alexa = draft['alexa'] as JsonRecord
  if (typeof alexa['defaultLocale'] !== 'string') {
    alexa['defaultLocale'] = 'es-ES'
  }
  if (!Array.isArray(alexa['enabledLocales'])) {
    alexa['enabledLocales'] = [alexa['defaultLocale']]
  }
  alexa['invocationNames'] = recordOrEmpty(alexa['invocationNames'])
  return draft
}

export function rawSettings(raw: JsonRecord): SkillPackageSettings {
  const alexa = recordOrEmpty(raw['alexa'])
  const defaultLocale =
    typeof alexa['defaultLocale'] === 'string'
      ? (alexa['defaultLocale'] as SupportedLocale)
      : 'es-ES'
  const enabledLocales = Array.isArray(alexa['enabledLocales'])
    ? (alexa['enabledLocales'] as SupportedLocale[])
    : [defaultLocale]
  const invocationNames: Partial<Record<SupportedLocale, string>> = {}
  for (const [locale, value] of Object.entries(
    recordOrEmpty(alexa['invocationNames']),
  )) {
    if (typeof value === 'string') {
      invocationNames[locale as SupportedLocale] = value
    }
  }
  const sslCertificateType = alexa['sslCertificateType']
  return {
    enabledLocales,
    defaultLocale,
    invocationNames,
    ...(typeof alexa['endpointUrl'] === 'string' && alexa['endpointUrl'] !== ''
      ? { endpointUrl: alexa['endpointUrl'] }
      : {}),
    ...(typeof sslCertificateType === 'string'
      ? { sslCertificateType: sslCertificateType as AlexaSslCertificateType }
      : {}),
  }
}

export function settingsFromConfig(config: BridgeConfig): SkillPackageSettings {
  const invocationNames: Partial<Record<SupportedLocale, string>> = {}
  for (const [locale, value] of Object.entries(config.alexa.invocationNames)) {
    if (typeof value === 'string') {
      invocationNames[locale as SupportedLocale] = value
    }
  }
  return {
    enabledLocales: enabledLocalesOf(config),
    defaultLocale: config.alexa.defaultLocale,
    invocationNames,
    ...(config.alexa.endpointUrl !== undefined
      ? { endpointUrl: config.alexa.endpointUrl }
      : {}),
    sslCertificateType: config.alexa.sslCertificateType,
  }
}

export function assembleFinalConfig(
  draft: JsonRecord,
  applicationId: string,
  allowedUserIds: readonly string[],
): JsonRecord {
  const finalConfig = cloneRecord(draft)
  const alexa = recordOrEmpty(finalConfig['alexa'])
  alexa['applicationId'] = applicationId.trim()
  alexa['allowedUserIds'] = [
    ...new Set(allowedUserIds.map((userId) => userId.trim()).filter(Boolean)),
  ]
  finalConfig['alexa'] = alexa
  return finalConfig
}

export function projectPackage(
  settings: SkillPackageSettings,
): Map<string, string> {
  return buildSkillPackageFiles(settings)
}

function listFiles(root: string, current = root): string[] {
  const output: string[] = []
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      output.push(...listFiles(root, full))
    } else if (entry.isFile()) {
      output.push(relative(root, full).replaceAll('\\', '/'))
    }
  }
  return output.sort()
}

/**
 * Compares the desired in-memory projection with the managed output. Extra
 * files count as a change so disabled locale models are removed on publish.
 */
export function packageMatches(
  files: ReadonlyMap<string, string>,
  outputDir: string,
): boolean {
  if (!existsSync(outputDir)) {
    return false
  }
  const expected = [...files.keys()].sort()
  const actual = listFiles(outputDir)
  if (expected.join('\n') !== actual.join('\n')) {
    return false
  }
  for (const [relativePath, contents] of files) {
    try {
      if (readFileSync(resolve(outputDir, relativePath), 'utf8') !== contents) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

export function setupNeedsPackageUpdate(
  raw: JsonRecord,
  outputDir: string,
): {
  settings: SkillPackageSettings
  files: Map<string, string>
  changed: boolean
} {
  const settings = rawSettings(raw)
  const files = projectPackage(settings)
  return { settings, files, changed: !packageMatches(files, outputDir) }
}

export function planSecuritySummary(raw: JsonRecord): string {
  const defaults = recordOrEmpty(raw['defaults'])
  const globalMode =
    typeof defaults['securityMode'] === 'string'
      ? defaults['securityMode']
      : 'read-only'
  const agents = recordOrEmpty(raw['agents'])
  const agentModes = Object.entries(agents)
    .filter(([, agent]) => recordOrEmpty(agent)['enabled'] !== false)
    .map(([id, agent]) => {
      const mode = recordOrEmpty(agent)['securityMode']
      return `${id}=${typeof mode === 'string' ? mode : globalMode}`
    })
  return agentModes.length > 0
    ? `${globalMode} (global); ${agentModes.join(', ')}`
    : globalMode
}
