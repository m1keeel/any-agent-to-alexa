import { existsSync } from 'node:fs'
import {
  AlexacliOutboundProvider,
  BridgeConfigSchema,
  loadConfig,
  resolveConfigPath,
  resolveEffectiveSecurityMode,
  SqliteStore,
  type BridgeConfig,
} from '@any-agent-alexa/core'
import {
  AskCliSkillPublisher,
  SkillPublisherError,
} from '@any-agent-alexa/alexa-skill'
import {
  createDefaultRegistry,
  inspectAntigravityConfig,
  inspectHermesConfig,
  inspectOpenCodeConfig,
} from '@any-agent-alexa/drivers'
import {
  defaultCliIo,
  writeJsonResult,
  type CliIo,
  type CommandResult,
} from '../ui/output.js'

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface DoctorCheck {
  name: string
  status: DoctorStatus
  detail: string
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

export interface DoctorOptions {
  configPath?: string
  config?: string
  json?: boolean
  log?: (line: string) => void
  io?: CliIo
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

function versionAtLeast(major: number, minor: number): boolean {
  const [currentMajor = 0, currentMinor = 0] = process.versions.node
    .split('.')
    .map((part) => Number.parseInt(part, 10))
  return (
    currentMajor > major || (currentMajor === major && currentMinor >= minor)
  )
}

async function checkNodeRuntime(): Promise<DoctorCheck> {
  if (!versionAtLeast(22, 13)) {
    return {
      name: 'node-runtime',
      status: 'fail',
      detail: `Node.js ${process.versions.node} is below the required 22.13.0`,
    }
  }
  try {
    const sqlite = await import('node:sqlite')
    if (typeof sqlite.DatabaseSync !== 'function') {
      return {
        name: 'node-runtime',
        status: 'fail',
        detail: 'node:sqlite is available but DatabaseSync is missing',
      }
    }
  } catch (error) {
    return {
      name: 'node-runtime',
      status: 'fail',
      detail: `import("node:sqlite") failed: ${(error as Error).message}`,
    }
  }
  return {
    name: 'node-runtime',
    status: 'pass',
    detail: `Node.js ${process.versions.node} with node:sqlite`,
  }
}

function checkSecurity(config: BridgeConfig): DoctorCheck[] {
  const checks: DoctorCheck[] = []

  if (config.alexa.devBypassSignature) {
    checks.push({
      name: 'security:signature-bypass',
      status: 'fail',
      detail: 'alexa.devBypassSignature must be false for a real deployment',
    })
  } else {
    checks.push({
      name: 'security:signature-bypass',
      status: 'pass',
      detail: 'Alexa signature verification is enforced',
    })
  }

  if (config.alexa.allowedUserIds.length === 0) {
    checks.push({
      name: 'security:allowlist',
      status: 'fail',
      detail: 'alexa.allowedUserIds is empty (fail-closed)',
    })
  } else {
    checks.push({
      name: 'security:allowlist',
      status: 'pass',
      detail: `${config.alexa.allowedUserIds.length} allowed Alexa user id(s)`,
    })
  }

  if (!LOOPBACK_HOSTS.has(config.localApi.host)) {
    checks.push({
      name: 'security:local-api-loopback',
      status: 'fail',
      detail: `localApi.host "${config.localApi.host}" is not a loopback address`,
    })
  } else {
    checks.push({
      name: 'security:local-api-loopback',
      status: 'pass',
      detail: `Local API bound to loopback (${config.localApi.host}:${config.localApi.port})`,
    })
  }

  const confirmWriteAgents = new Set<string>()
  if (config.defaults.securityMode === 'confirm-write') {
    confirmWriteAgents.add('(defaults)')
  }
  for (const [agentId, agent] of Object.entries(config.agents)) {
    if (!agent.enabled) {
      continue
    }
    if (
      resolveEffectiveSecurityMode(config, agentId, null) === 'confirm-write'
    ) {
      confirmWriteAgents.add(agentId)
    }
    for (const workspaceId of Object.keys(config.workspaces)) {
      if (
        resolveEffectiveSecurityMode(config, agentId, workspaceId) ===
        'confirm-write'
      ) {
        confirmWriteAgents.add(`${agentId}@${workspaceId}`)
      }
    }
  }
  if (confirmWriteAgents.size > 0) {
    const hasPin = Boolean(config.security.pinHash && config.security.pinSalt)
    const usage = [...confirmWriteAgents].join(', ')
    if (hasPin) {
      checks.push({
        name: 'security:confirm-write',
        status: 'pass',
        detail: `confirm-write enabled with verbal PIN configured: ${usage}`,
      })
    } else {
      checks.push({
        name: 'security:confirm-write',
        status: 'fail',
        detail: `confirm-write is used by ${usage}, but no verbal PIN is configured. Run 'aata security pin'.`,
      })
    }
  } else {
    checks.push({
      name: 'security:confirm-write',
      status: 'pass',
      detail: 'No enabled agent uses confirm-write',
    })
  }

  return checks
}

async function checkDatabase(config: BridgeConfig): Promise<DoctorCheck> {
  const dbPath = config.storage.dbPath

  // Diagnostics must never create a database or recover live jobs. If the file
  // does not exist yet, that is normal before the first daemon start.
  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    return {
      name: 'sqlite',
      status: 'pass',
      detail: `Database does not exist yet at ${dbPath}; it will be created on first start`,
    }
  }

  let store: SqliteStore | undefined
  try {
    store = new SqliteStore(dbPath, { recoverInterrupted: false })
    if (!store.ping()) {
      return {
        name: 'sqlite',
        status: 'fail',
        detail: 'SELECT 1 returned an unexpected result',
      }
    }
    return {
      name: 'sqlite',
      status: 'pass',
      detail: `Database is writable at ${dbPath}`,
    }
  } catch (error) {
    return {
      name: 'sqlite',
      status: 'fail',
      detail: `Cannot open database: ${(error as Error).message}`,
    }
  } finally {
    store?.close()
  }
}

async function checkOutbound(config: BridgeConfig): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []

  if (!config.outbound.alexa.enabled) {
    checks.push({
      name: 'outbound:alexa',
      status: 'pass',
      detail: 'outbound.alexa is disabled',
    })
  } else {
    const provider = new AlexacliOutboundProvider({
      binary: config.outbound.alexa.binary,
      timeoutMs: config.outbound.alexa.timeoutMs,
    })
    const health = await provider.healthcheck()
    checks.push({
      name: 'outbound:alexacli',
      status: health.ok ? 'pass' : 'fail',
      detail: health.detail ?? (health.ok ? 'healthy' : 'unhealthy'),
    })

    const defaultDevice = config.outbound.alexa.defaultDevice
    if (defaultDevice !== undefined) {
      if (!health.ok) {
        checks.push({
          name: 'outbound:default-device',
          status: 'warn',
          detail: `Cannot verify defaultDevice "${defaultDevice}" until alexacli authentication succeeds`,
        })
      } else {
        try {
          const devices = await provider.listDevices()
          const match = devices.find(
            (device) =>
              device.name.toLowerCase() === defaultDevice.toLowerCase(),
          )
          checks.push({
            name: 'outbound:default-device',
            status: match !== undefined ? 'pass' : 'fail',
            detail:
              match !== undefined
                ? `defaultDevice "${defaultDevice}" matches an Echo device`
                : `defaultDevice "${defaultDevice}" was not returned by alexacli (${devices
                    .map((device) => device.name)
                    .join(', ')}).`,
          })
        } catch (error) {
          checks.push({
            name: 'outbound:default-device',
            status: 'fail',
            detail: `Cannot list Echo devices: ${(error as Error).message}`,
          })
        }
      }
    }
  }

  if (!config.notifications.enabled) {
    checks.push({
      name: 'notifications',
      status: 'pass',
      detail: 'notifications are disabled',
    })
    return checks
  }

  const enabledChannels = config.notifications.channels.filter(
    (channel) => channel.enabled,
  )
  if (enabledChannels.length === 0) {
    checks.push({
      name: 'notifications:channels',
      status: 'warn',
      detail: 'notifications.enabled is true but no channel is enabled',
    })
  } else {
    checks.push({
      name: 'notifications:channels',
      status: 'pass',
      detail: `${String(enabledChannels.length)} enabled notification channel(s)`,
    })
  }

  for (const channel of enabledChannels) {
    if (channel.type !== 'webhook') {
      continue
    }
    let url: URL
    try {
      url = new URL(channel.url)
    } catch {
      continue
    }
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      checks.push({
        name: `notifications:webhook:${channel.id}`,
        status: 'warn',
        detail:
          'Webhook uses plain http:// to a non-loopback host; delivery is unencrypted.',
      })
    }
  }

  return checks
}

async function checkSkillPublisher(
  config: BridgeConfig,
): Promise<DoctorCheck[]> {
  if (config.alexa.publishing === undefined) {
    return []
  }
  const publishing = config.alexa.publishing
  const publisher = new AskCliSkillPublisher({
    binary: publishing.binary,
    profile: publishing.profile,
  })
  const health = await publisher.healthcheck()
  if (!health.ok) {
    return [
      {
        name: 'skill:ask-cli',
        status: 'warn',
        detail: `ask-cli is not ready: ${health.detail ?? 'healthcheck failed'}`,
      },
    ]
  }
  try {
    const vendors = await publisher.listVendors()
    return [
      {
        name: 'skill:ask-cli',
        status: 'pass',
        detail: `ask-cli ${health.version ?? 'installed'}, profile "${publishing.profile}", ${String(vendors.length)} vendor(s)`,
      },
    ]
  } catch (error) {
    const detail =
      error instanceof SkillPublisherError
        ? `${error.code}: ${error.message}`
        : (error as Error).message
    return [
      {
        name: 'skill:ask-cli',
        status: 'warn',
        detail,
      },
    ]
  }
}

async function checkDrivers(config: BridgeConfig): Promise<DoctorCheck[]> {
  const registry = createDefaultRegistry()
  const enabledAgents = Object.entries(config.agents).filter(
    ([, agent]) => agent.enabled,
  )
  if (enabledAgents.length === 0) {
    return [
      {
        name: 'drivers',
        status: 'fail',
        detail: 'No enabled agents configured',
      },
    ]
  }

  const checks: DoctorCheck[] = []
  for (const [agentId, agent] of enabledAgents) {
    const name = `driver:${agentId}`
    try {
      registry.validateDriverConfig(agent.driver, agent.driverConfig)
      const driver = registry.getDriver(agent.driver, agent.driverConfig)
      if (driver === undefined) {
        checks.push({
          name,
          status: 'fail',
          detail: `Driver "${agent.driver}" is not registered`,
        })
        continue
      }

      const openCodeInspection =
        agent.driver === 'opencode'
          ? await inspectOpenCodeConfig(agent.driverConfig)
          : null
      if (openCodeInspection !== null && !openCodeInspection.ok) {
        checks.push({
          name,
          status:
            openCodeInspection.code === 'OPENCODE_VERSION_UNSUPPORTED' &&
            openCodeInspection.detected !== undefined
              ? 'warn'
              : 'fail',
          detail: `${openCodeInspection.code}: ${openCodeInspection.message}`,
        })
        continue
      }

      const hermesInspection =
        agent.driver === 'hermes'
          ? await inspectHermesConfig(agent.driverConfig)
          : null
      if (hermesInspection !== null && !hermesInspection.ok) {
        checks.push({
          name,
          status: 'fail',
          detail: `${hermesInspection.code ?? 'HERMES_INSPECTION_FAILED'}: ${
            hermesInspection.message ?? 'Hermes inspection failed'
          }`,
        })
        continue
      }

      const antigravityInspection =
        agent.driver === 'antigravity'
          ? await inspectAntigravityConfig(agent.driverConfig)
          : null
      if (antigravityInspection !== null && !antigravityInspection.ok) {
        checks.push({
          name,
          status: 'fail',
          detail: `${
            antigravityInspection.code ?? 'ANTIGRAVITY_INSPECTION_FAILED'
          }: ${
            antigravityInspection.message ?? 'Antigravity inspection failed'
          }`,
        })
        continue
      }

      const result = await driver.healthcheck(agent.driverConfig)
      const selectionDetail =
        openCodeInspection !== null && openCodeInspection.ok
          ? `binary=${openCodeInspection.binary}, version=${openCodeInspection.version}, transport=${openCodeInspection.transport}; `
          : hermesInspection !== null && hermesInspection.ok
            ? `binary=${hermesInspection.binary}, version=${hermesInspection.version ?? 'http'}, transport=${hermesInspection.transport}; `
            : antigravityInspection !== null && antigravityInspection.ok
              ? `binary=${antigravityInspection.binary}, version=${antigravityInspection.version ?? 'unknown'}, transport=${antigravityInspection.transport}; `
              : ''
      const openCodeMidRunPinWarning =
        result.ok &&
        openCodeInspection !== null &&
        openCodeInspection.ok &&
        openCodeInspection.transport === 'acp' &&
        agent.driverConfig['requireMidRunPin'] === true
      const healthDetail =
        result.detail ?? (result.ok ? 'healthy' : 'unhealthy')
      const detail =
        selectionDetail !== '' && !healthDetail.startsWith('binary=')
          ? `${selectionDetail}${healthDetail}`
          : healthDetail
      checks.push({
        name,
        status: result.ok
          ? openCodeMidRunPinWarning
            ? 'warn'
            : 'pass'
          : 'fail',
        detail: openCodeMidRunPinWarning
          ? `${detail}; WARN: OpenCode 2.x ACP does not emit session/request_permission by default; requireMidRunPin is ignored and write turns are gated by the pre-flight verbal PIN`
          : detail,
      })
    } catch (error) {
      checks.push({
        name,
        status: 'fail',
        detail: (error as Error).message,
      })
    }
  }
  return checks
}

export async function diagnose(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  checks.push(await checkNodeRuntime())

  const configPath = resolveConfigPath(options.config ?? options.configPath)
  let config: BridgeConfig | undefined
  if (!existsSync(configPath)) {
    checks.push({
      name: 'config',
      status: 'fail',
      detail: `Config file not found at ${configPath}. Run "aata setup" first.`,
    })
  } else {
    try {
      const loaded = loadConfig({ path: configPath })
      const validated = BridgeConfigSchema.parse(loaded)
      config = validated
      checks.push({
        name: 'config',
        status: 'pass',
        detail: `Valid config at ${configPath}`,
      })
    } catch (error) {
      checks.push({
        name: 'config',
        status: 'fail',
        detail: (error as Error).message,
      })
    }
  }

  if (config === undefined) {
    for (const name of [
      'security:signature-bypass',
      'security:allowlist',
      'security:local-api-loopback',
      'security:confirm-write',
      'sqlite',
      'outbound:alexa',
      'notifications',
      'drivers',
    ]) {
      checks.push({
        name,
        status: 'skip',
        detail: 'Skipped: config is missing or invalid',
      })
    }
  } else {
    checks.push(...checkSecurity(config))
    checks.push(await checkDatabase(config))
    checks.push(...(await checkOutbound(config)))
    checks.push(...(await checkSkillPublisher(config)))
    checks.push(...(await checkDrivers(config)))
  }

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checks,
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<number> {
  const configPath = resolveConfigPath(options.config ?? options.configPath)
  const io: CliIo =
    options.io ??
    (options.log !== undefined
      ? { out: options.log, err: options.log }
      : defaultCliIo)
  const report = await diagnose(options)

  if (options.json === true) {
    let result: CommandResult
    if (report.ok) {
      result = {
        status: 'ready',
        actions: [],
        changed: false,
        configPath,
        data: { ok: true, checks: report.checks },
      }
    } else {
      const failing = report.checks.filter((check) => check.status === 'fail')
      result = {
        status: 'error',
        actions: [],
        changed: false,
        configPath,
        error: {
          code: 'DOCTOR_FAILED',
          message: `Doctor found ${String(failing.length)} failing check(s): ${failing
            .map((check) => check.name)
            .join(', ')}.`,
        },
        data: { ok: false, checks: report.checks },
      }
    }
    writeJsonResult(io, result)
  } else {
    for (const check of report.checks) {
      io.out(`[${check.status.toUpperCase()}] ${check.name}: ${check.detail}`)
    }
    io.out(report.ok ? 'Doctor: OK' : 'Doctor: FAILED')
  }

  return report.ok ? 0 : 1
}
