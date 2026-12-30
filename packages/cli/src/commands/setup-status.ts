import { existsSync } from 'node:fs'
import {
  ConfigError,
  enabledLocalesOf,
  type BridgeConfig,
} from '@any-agent-alexa/core'
import { isExecutableAvailable } from '@any-agent-alexa/drivers'
import { ensureDraftShape, type JsonRecord } from '../setup/planner.js'
import { loadSetupState, type SetupState } from '../config/setup-state.js'
import {
  stripSetupIdentity,
  validateSetupDraft,
  type EditableState,
} from '../config/editable-state.js'
import { detectAgentKinds } from '../setup/draft.js'
import {
  detectTunnelSuggestion,
  type TunnelDetector,
  type TunnelSuggestion,
} from '../setup/tunnel.js'
import {
  createCommandContext,
  emitResult,
  formatAataCommand,
  type CommandContext,
  type CommandOptions,
} from './common.js'
import { inspectRuntime, type RuntimeInspection } from '../runtime.js'

export type SetupOnboardingState =
  | 'unconfigured'
  | 'local_ready'
  | 'console_ready'
  | 'pairing'
  | 'ready'
  | 'invalid_config'

export interface SetupStatusOptions extends CommandOptions {
  detectAgents?:
    (() => Iterable<string> | Promise<Iterable<string>>) | Iterable<string>
  detectTunnel?: TunnelDetector
  isAvailable?: (binary: string, env: NodeJS.ProcessEnv) => boolean
  env?: NodeJS.ProcessEnv
  inspectRuntime?: () => Promise<RuntimeInspection>
}

interface RuntimeStatus {
  ok: boolean
  runtime: 'node' | 'bun'
  nodeVersion: string
  bunVersion?: string
  standalone: boolean
  hasSqlite: boolean
}

async function checkRuntime(
  inspect: () => Promise<RuntimeInspection> = inspectRuntime,
): Promise<RuntimeStatus> {
  const runtime = await inspect()
  return {
    ok: runtime.ok,
    runtime: runtime.runtime,
    nodeVersion: runtime.nodeVersion,
    ...(runtime.bunVersion !== undefined
      ? { bunVersion: runtime.bunVersion }
      : {}),
    standalone: runtime.standalone,
    hasSqlite: runtime.hasSqlite,
  }
}

function errorSummary(error: unknown): { code: string; message: string } {
  return {
    code: error instanceof ConfigError ? error.code : 'INVALID_CONFIG',
    message: (error as Error).message,
  }
}

interface ResolvedState {
  state: SetupOnboardingState
  editable: EditableState | null
  error?: { code: string; message: string }
  invalidPath?: string
}

function resolveOnboardingState(context: CommandContext): ResolvedState {
  try {
    const loaded = context.store.load()
    if (loaded.exists) {
      try {
        const config = context.store.validate(loaded.raw)
        return {
          state: 'ready',
          editable: {
            mode: 'config',
            raw: loaded.raw,
            config,
            sha256: loaded.sha256,
          },
        }
      } catch (error) {
        return {
          state: 'invalid_config',
          editable: null,
          error: errorSummary(error),
          invalidPath: context.paths.configPath,
        }
      }
    }
    let setup: SetupState | null
    try {
      setup = loadSetupState(context.paths.setupStatePath)
    } catch (error) {
      return {
        state: 'invalid_config',
        editable: null,
        error: errorSummary(error),
        invalidPath: context.paths.setupStatePath,
      }
    }
    if (setup === null) {
      return { state: 'unconfigured', editable: null }
    }
    try {
      const raw = ensureDraftShape(
        stripSetupIdentity(setup.draft),
        context.paths.configPath,
      )
      const allowedUserIds = [...setup.allowedUserIds]
      const config = validateSetupDraft(
        context.store,
        raw,
        setup.applicationId,
        allowedUserIds,
      )
      return {
        state: setup.stage,
        editable: {
          mode: 'setup',
          raw,
          config,
          state: setup,
          ...(setup.applicationId !== undefined
            ? { applicationId: setup.applicationId }
            : {}),
          allowedUserIds,
        },
      }
    } catch (error) {
      return {
        state: 'invalid_config',
        editable: null,
        error: errorSummary(error),
        invalidPath: context.paths.setupStatePath,
      }
    }
  } catch (error) {
    return {
      state: 'invalid_config',
      editable: null,
      error: errorSummary(error),
      invalidPath: context.paths.configPath,
    }
  }
}

function summaryFor(
  editable: EditableState,
  skillPackagePath: string,
): Record<string, unknown> | null {
  const config: BridgeConfig = editable.config
  const hasApplicationId =
    editable.mode === 'config'
      ? config.alexa.applicationId.trim() !== ''
      : editable.applicationId !== undefined
  const allowedUserCount =
    editable.mode === 'config'
      ? config.alexa.allowedUserIds.length
      : editable.allowedUserIds.length
  return {
    enabledLocales: enabledLocalesOf(config),
    defaultLocale: config.alexa.defaultLocale,
    agents: Object.entries(config.agents).map(([id, agent]) => ({
      id,
      driver: agent.driver,
      enabled: agent.enabled,
    })),
    workspaces: Object.entries(config.workspaces).map(([id, workspace]) => ({
      id,
      path: workspace.path,
    })),
    defaultSecurityMode: config.defaults.securityMode,
    hasPin: Boolean(config.security.pinHash && config.security.pinSalt),
    hasEndpointUrl: config.alexa.endpointUrl !== undefined,
    endpointUrl: config.alexa.endpointUrl ?? null,
    sslCertificateType: config.alexa.sslCertificateType,
    hasApplicationId,
    allowedUserCount,
    echoEnabled: config.outbound.alexa.enabled,
    skillPackageExists: existsSync(skillPackagePath),
  }
}

function exposeNextStep(publicPort: number, tunnel: TunnelSuggestion): string {
  if (tunnel.kind === 'tailscale' && tunnel.funnelActive === true) {
    return `Tailscale Funnel is already active for port ${String(publicPort)} (${tunnel.suggestedEndpointUrl}).`
  }
  if (tunnel.kind === 'none' && tunnel.tailscaleInstalled === true) {
    return `Tailscale is installed (${tunnel.tailscaleState ?? 'not running'}). Start Tailscale and run 'tailscale funnel ${String(publicPort)}', or use '${tunnel.cloudflareFallbackCommand}'.`
  }
  return `Expose only port ${String(publicPort)} with 'tailscale funnel ${String(publicPort)}' or 'cloudflared tunnel --url http://127.0.0.1:${String(publicPort)}'.`
}

function nextStepsForState(
  state: SetupOnboardingState,
  publicPort: number,
  configPath: string,
  setupStatePath: string,
  invalidPath: string | undefined,
  tunnel: TunnelSuggestion,
): string[] {
  switch (state) {
    case 'unconfigured':
      return [
        `Run "${formatAataCommand('setup init --agent <driver> --locale <locale> --yes --json', configPath)}" to create a setup draft.`,
      ]
    case 'local_ready':
      return [
        `Deploy the Alexa skill with "${formatAataCommand('skill deploy', configPath)}" or configure the Skill ID with "${formatAataCommand('skill configure --skill-id <id>', configPath)}".`,
        exposeNextStep(publicPort, tunnel),
        `Run "${formatAataCommand('setup pair --timeout 180 --json', configPath)}" while triggering the skill from Alexa.`,
      ]
    case 'console_ready':
      return [
        exposeNextStep(publicPort, tunnel),
        `Run "${formatAataCommand('setup pair --timeout 180 --json', configPath)}" while triggering the skill from Alexa.`,
        `After confirming the captured user, run "${formatAataCommand('setup --resume --user-id <id> --yes --json', configPath)}".`,
      ]
    case 'pairing':
      return [
        `Run "${formatAataCommand('setup pair --timeout 180 --json', configPath)}" while triggering the skill from Alexa.`,
        `After confirming the captured user, run "${formatAataCommand('setup --resume --user-id <id> --yes --json', configPath)}".`,
      ]
    case 'ready':
      return [
        `Run "${formatAataCommand('doctor --json', configPath)}" to verify the installation.`,
        `Start the bridge with "${formatAataCommand('start', configPath)}".`,
      ]
    case 'invalid_config': {
      const target = invalidPath ?? configPath
      if (target === setupStatePath) {
        return [
          `Fix the invalid setup draft at ${target}.`,
          `Or reset it with "${formatAataCommand('setup init --force --agent <driver> --locale <locale> --yes --json', configPath)}".`,
          `Then re-run "${formatAataCommand('setup status --json', configPath)}" to verify the next onboarding step.`,
        ]
      }
      return [
        `Fix the invalid configuration at ${target}.`,
        `Then re-run "${formatAataCommand('setup status --json', configPath)}" to verify the next onboarding step.`,
      ]
    }
  }
}

function runtimeSummaryLine(runtime: RuntimeStatus): string {
  const sqlite = runtime.hasSqlite ? 'with node:sqlite' : 'without node:sqlite'
  if (runtime.runtime === 'bun') {
    const version = runtime.bunVersion ?? 'unknown'
    return runtime.standalone
      ? `Runtime: Bun ${version} AOT standalone binary ${sqlite}`
      : `Runtime: Bun ${version} ${sqlite}`
  }
  return `Runtime: Node.js ${runtime.nodeVersion} ${sqlite}`
}

function tunnelSummaryLine(tunnel: TunnelSuggestion): string {
  if (tunnel.kind === 'tailscale') {
    return tunnel.funnelActive
      ? `Tunnel: tailscale (${tunnel.suggestedEndpointUrl}, funnel active)`
      : `Tunnel: tailscale (${tunnel.suggestedEndpointUrl})`
  }
  if (tunnel.tailscaleInstalled) {
    return `Tunnel: none (tailscale: ${tunnel.tailscaleState ?? 'installed'})`
  }
  return 'Tunnel: none'
}

export async function runSetupStatus(
  options: SetupStatusOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  const env = options.env ?? process.env
  const isAvailable = options.isAvailable ?? isExecutableAvailable
  const detectTunnel = options.detectTunnel ?? detectTunnelSuggestion
  const detectAgents = options.detectAgents ?? (() => detectAgentKinds(env))

  const runtime = await checkRuntime(options.inspectRuntime)
  const resolved = resolveOnboardingState(context)
  const config = resolved.editable?.config
  const publicPort = config?.server.port ?? 3456
  const detectedAgents = Array.from(
    await Promise.resolve(
      typeof detectAgents === 'function'
        ? (detectAgents as () => Iterable<string> | Promise<Iterable<string>>)()
        : detectAgents,
    ),
  )

  let tunnel: TunnelSuggestion
  try {
    tunnel = await detectTunnel(publicPort, { env })
  } catch {
    tunnel = {
      kind: 'none',
      suggestedSslCertificateType: 'Wildcard',
      cloudflareFallbackCommand: `cloudflared tunnel --url http://127.0.0.1:${String(publicPort)}`,
      tailscaleFallbackCommand: `tailscale funnel ${String(publicPort)}`,
      tailscaleInstalled: false,
    }
  }

  let askBinary = 'ask'
  let alexacliBinary = 'alexacli'
  if (resolved.editable !== null) {
    const raw = resolved.editable.raw
    const alexa = record(raw['alexa'])
    const publishing = record(alexa['publishing'])
    if (
      typeof publishing['binary'] === 'string' &&
      publishing['binary'].trim() !== ''
    ) {
      askBinary = publishing['binary']
    }
    const outbound = record(raw['outbound'])
    const outboundAlexa = record(outbound['alexa'])
    if (
      typeof outboundAlexa['binary'] === 'string' &&
      outboundAlexa['binary'].trim() !== ''
    ) {
      alexacliBinary = outboundAlexa['binary']
    }
  }

  const tools = {
    askCliAvailable: isAvailable(askBinary, env),
    alexacliAvailable: isAvailable(alexacliBinary, env),
  }
  const summary =
    resolved.editable !== null
      ? summaryFor(resolved.editable, context.paths.skillPackagePath)
      : null
  const nextSteps = nextStepsForState(
    resolved.state,
    publicPort,
    context.paths.configPath,
    context.paths.setupStatePath,
    resolved.invalidPath,
    tunnel,
  )
  return emitResult(
    context.io,
    {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      data: {
        state: resolved.state,
        paths: {
          configPath: context.paths.configPath,
          setupStatePath: context.paths.setupStatePath,
          skillPackagePath: context.paths.skillPackagePath,
        },
        runtime,
        detectedAgents,
        tunnel,
        tools,
        summary,
        ...(resolved.error !== undefined ? { error: resolved.error } : {}),
      },
      nextSteps,
    },
    {
      json: context.options.json === true,
      humanLines: [
        `State: ${resolved.state}`,
        runtimeSummaryLine(runtime),
        tunnelSummaryLine(tunnel),
        `Detected agents: ${
          detectedAgents.length > 0 ? detectedAgents.join(', ') : '(none)'
        }`,
        `ask-cli available: ${String(tools.askCliAvailable)}`,
        `alexacli available: ${String(tools.alexacliAvailable)}`,
      ],
      nonInteractive: !context.interactive,
    },
  )
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}
