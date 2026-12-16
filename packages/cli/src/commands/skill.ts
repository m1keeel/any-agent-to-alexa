import {
  AlexaEndpointUrlSchema,
  ConfigError,
  type AlexaSslCertificateType,
} from '@any-agent-alexa/core'
import {
  SkillPublisherError,
  buildSkillPackageFiles,
  deploySkillPackage,
  inspectSkillStatus,
  isPlaceholderEndpointUrl,
  type AlexaSkillPublisher,
  type DeploySkillResult,
  type SkillRemoteReport,
} from '@any-agent-alexa/alexa-skill'
import {
  createCommandContext,
  emitPlan,
  emitResult,
  errorFromUnknown,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'
import {
  applyDeployResultToRaw,
  applyEndpointToRaw,
  applySslCertificateToRaw,
  defaultPublisherFactory,
  ensureAskReady,
  ensureEndpointUrl,
  persistSkillDeployment,
  resolvePublishingRuntime,
  resolveSslCertificateType,
  resolveVendorForDeploy,
  skillUiFor,
  PLACEHOLDER_ENDPOINT_MESSAGE,
  type SkillAvailabilityCheck,
  type SkillCommandRunner,
  type SkillPublisherFactory,
  type TunnelDetector,
} from '../setup/skill.js'
import { RESTART_REMINDER } from '../ui/output.js'
import { loadSetupState, type SetupState } from '../config/setup-state.js'
import { cloneRecord, rawSettings, type JsonRecord } from '../setup/planner.js'

export interface SkillCommandOptions extends CommandOptions {
  profile?: string
  binary?: string
  noBrowser?: boolean
  /** Commander exposes `--no-browser` as `browser: false`. */
  browser?: boolean
  /** Test/embedding hooks. */
  skillEnv?: NodeJS.ProcessEnv
  skillIsAvailable?: SkillAvailabilityCheck
  skillRunCommand?: SkillCommandRunner
  skillPublisherFactory?: SkillPublisherFactory
  skillDetectTunnel?: TunnelDetector
  skillSleep?: (milliseconds: number) => Promise<void>
  skillNow?: () => number
}

export interface SkillDeployCommandOptions extends SkillCommandOptions {
  endpointUrl?: string
  sslCert?: string
  vendorId?: string
  skillId?: string
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

type SkillState =
  | {
      mode: 'config'
      raw: JsonRecord
      applicationId: string
      sha256: string
    }
  | {
      mode: 'setup'
      raw: JsonRecord
      applicationId?: string
      state: SetupState
    }

function isCommandResult(
  value: SkillState | CommandResult,
): value is CommandResult {
  return 'status' in value
}

function loadSkillState(
  context: CommandContext,
  options: { strictConfig?: boolean } = {},
): SkillState | CommandResult {
  let loaded
  let configError: unknown
  try {
    loaded = context.store.load()
  } catch (error) {
    configError = error
    if (options.strictConfig === true) {
      return errorFromUnknown(context.paths, error)
    }
  }

  if (loaded !== undefined && loaded.exists) {
    try {
      const config = context.store.validate(loaded.raw)
      return {
        mode: 'config',
        raw: loaded.raw,
        applicationId: config.alexa.applicationId,
        sha256: loaded.sha256,
      }
    } catch (error) {
      configError = error
      if (options.strictConfig === true) {
        return errorFromUnknown(context.paths, error)
      }
    }
  }

  let state: SetupState | null = null
  try {
    state = loadSetupState(context.paths.setupStatePath)
  } catch (error) {
    if (configError === undefined) {
      return errorFromUnknown(context.paths, error)
    }
  }
  if (state !== null) {
    return {
      mode: 'setup',
      raw: state.draft,
      ...(state.applicationId !== undefined
        ? { applicationId: state.applicationId }
        : {}),
      state,
    }
  }

  if (configError !== undefined) {
    return errorFromUnknown(context.paths, configError)
  }
  return {
    status: 'error',
    actions: [],
    changed: false,
    configPath: context.paths.configPath,
    error: {
      code: 'SKILL_SETUP_REQUIRED',
      message:
        "No config.json or setup.json was found. Run 'aata setup' first.",
    },
  }
}

function skillError(context: CommandContext, error: unknown): number {
  const code =
    error instanceof SkillPublisherError
      ? error.code
      : error instanceof ConfigError
        ? error.code
        : 'SKILL_COMMAND_FAILED'
  return emitResult(
    context.io,
    {
      status: 'error',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      error: { code, message: (error as Error).message },
      ...(error instanceof SkillPublisherError && error.vendors !== undefined
        ? { data: { vendors: error.vendors } }
        : {}),
    },
    {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    },
  )
}

function publisherFor(
  options: SkillCommandOptions,
  runtime: { binary: string; profile: string },
): AlexaSkillPublisher {
  const factory = options.skillPublisherFactory ?? defaultPublisherFactory
  return factory({
    binary: runtime.binary,
    profile: runtime.profile,
    env: options.skillEnv ?? process.env,
  })
}

function noBrowserFor(options: SkillCommandOptions): boolean {
  return options.noBrowser === true || options.browser === false
}

export async function runSkillAuth(
  options: SkillCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    let raw: JsonRecord = {}
    const state = loadSkillState(context, { strictConfig: true })
    if (isCommandResult(state)) {
      if (state.error?.code !== 'SKILL_SETUP_REQUIRED') {
        return emitResult(context.io, state, {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        })
      }
    } else {
      raw = state.raw
    }
    const runtime = resolvePublishingRuntime(raw, {
      ...(options.binary !== undefined ? { binary: options.binary } : {}),
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
    })
    const ui = skillUiFor(
      context.prompt,
      context.io,
      context.options.json === true,
    )
    const ready = await ensureAskReady({
      binary: runtime.binary,
      profile: runtime.profile,
      env: options.skillEnv ?? process.env,
      prompt: context.prompt,
      interactive: context.interactive,
      yes: context.options.yes === true,
      noBrowser: noBrowserFor(options),
      ...(options.skillIsAvailable !== undefined
        ? { isAvailable: options.skillIsAvailable }
        : {}),
      ...(options.skillRunCommand !== undefined
        ? { runCommand: options.skillRunCommand }
        : {}),
      ...(options.skillPublisherFactory !== undefined
        ? { publisherFactory: options.skillPublisherFactory }
        : {}),
      ui,
    })
    if (!ready.ok) {
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: { code: ready.code, message: ready.message },
          ...(ready.vendors !== undefined
            ? { data: { vendors: ready.vendors } }
            : {}),
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }

    const lines = [
      `ask-cli authentication is valid (profile "${runtime.profile}").`,
      ...ready.vendors.map((vendor) => `Vendor: ${vendor.id} (${vendor.name})`),
    ]
    return emitResult(
      context.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        data: {
          profile: runtime.profile,
          binary: runtime.binary,
          vendors: ready.vendors,
        },
      },
      {
        json: context.options.json === true,
        humanLines: lines,
        nonInteractive: !context.interactive,
      },
    )
  } catch (error) {
    return skillError(context, error)
  }
}

function deployPlanLines(plan: {
  mode: 'config' | 'setup'
  action: string
  skillId?: string
  vendorId?: string
  profile: string
  endpointUrl?: string
  sslCertificateType: AlexaSslCertificateType
  enabledLocales: string[]
  configPath: string
  skillPackagePath: string
}): string[] {
  return [
    `Operation: ${plan.action}`,
    `Skill ID: ${plan.skillId ?? '(created by Amazon)'}`,
    `Vendor: ${plan.vendorId ?? '(auto-select during deploy)'}`,
    `ask-cli profile: ${plan.profile}`,
    `Endpoint: ${plan.endpointUrl ?? '(required before deploy)'}`,
    `SSL certificate: ${plan.sslCertificateType}`,
    `Locales: ${plan.enabledLocales.join(', ')}`,
    'Stage: development',
    'Enable for testing: yes',
    `Config: ${plan.configPath}`,
    `Skill package: ${plan.skillPackagePath}`,
    plan.mode === 'setup'
      ? 'After deploy: run "aata setup --resume" to pair the Echo.'
      : 'After deploy: restart "aata start" and test from an Echo.',
  ]
}

export async function runSkillDeploy(
  options: SkillDeployCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    const state = loadSkillState(context)
    if (isCommandResult(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }

    const candidate = cloneRecord(state.raw)
    const runtime = resolvePublishingRuntime(candidate, {
      ...(options.binary !== undefined ? { binary: options.binary } : {}),
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
    })
    const alexa = record(candidate['alexa'])
    const publicPort = Number(record(candidate['server'])['port'] ?? 3456)
    const sslCertificateType = resolveSslCertificateType(
      options.sslCert ??
        (typeof alexa['sslCertificateType'] === 'string'
          ? alexa['sslCertificateType']
          : undefined),
    )
    const existingSkillId =
      options.skillId?.trim() !== undefined && options.skillId?.trim() !== ''
        ? options.skillId.trim()
        : state.applicationId
    const configuredVendorId =
      options.vendorId?.trim() !== undefined && options.vendorId?.trim() !== ''
        ? options.vendorId.trim()
        : runtime.vendorId
    const providedEndpoint =
      options.endpointUrl !== undefined
        ? options.endpointUrl
        : typeof alexa['endpointUrl'] === 'string'
          ? alexa['endpointUrl']
          : undefined

    if (context.options.dryRun === true) {
      if (providedEndpoint !== undefined && providedEndpoint.trim() !== '') {
        if (isPlaceholderEndpointUrl(providedEndpoint)) {
          return emitResult(
            context.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: context.paths.configPath,
              error: {
                code: 'ENDPOINT_REQUIRED',
                message: PLACEHOLDER_ENDPOINT_MESSAGE,
              },
            },
            {
              json: context.options.json === true,
              nonInteractive: !context.interactive,
            },
          )
        }
        const endpointResult =
          AlexaEndpointUrlSchema.safeParse(providedEndpoint)
        if (!endpointResult.success) {
          return emitResult(
            context.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: context.paths.configPath,
              error: {
                code: 'ENDPOINT_REQUIRED',
                message:
                  endpointResult.error.issues[0]?.message ??
                  'The endpoint must be an HTTPS URL ending in /alexa.',
              },
            },
            {
              json: context.options.json === true,
              nonInteractive: !context.interactive,
            },
          )
        }
      }
      const planLines = deployPlanLines({
        mode: state.mode,
        action:
          existingSkillId === undefined
            ? 'create a new development-stage skill'
            : `update skill ${existingSkillId}`,
        ...(existingSkillId !== undefined ? { skillId: existingSkillId } : {}),
        ...(configuredVendorId !== undefined
          ? { vendorId: configuredVendorId }
          : {}),
        profile: runtime.profile,
        ...(providedEndpoint !== undefined
          ? { endpointUrl: providedEndpoint }
          : {}),
        sslCertificateType,
        enabledLocales: rawSettings(candidate).enabledLocales,
        configPath: context.paths.configPath,
        skillPackagePath: context.paths.skillPackagePath,
      })
      if (context.options.json === true) {
        return emitResult(
          context.io,
          {
            status: 'planned',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
            skillPackagePath: context.paths.skillPackagePath,
            data: {
              mode: state.mode,
              action: existingSkillId === undefined ? 'create' : 'update',
              ...(existingSkillId !== undefined
                ? { skillId: existingSkillId }
                : {}),
              ...(configuredVendorId !== undefined
                ? { vendorId: configuredVendorId }
                : {}),
              profile: runtime.profile,
              ...(providedEndpoint !== undefined
                ? { endpointUrl: providedEndpoint }
                : {}),
              sslCertificateType,
              enabledLocales: rawSettings(candidate).enabledLocales,
              stage: 'development',
              enableForTesting: true,
            },
          },
          { json: true, nonInteractive: true },
        )
      }
      emitPlan(context.io, planLines, { json: false })
      return 0
    }

    const endpoint = await ensureEndpointUrl({
      ...(providedEndpoint !== undefined
        ? { endpointUrl: providedEndpoint }
        : {}),
      publicPort: Number.isFinite(publicPort) ? publicPort : 3456,
      prompt: context.prompt,
      interactive: context.interactive,
      yes: context.options.yes === true,
      env: options.skillEnv ?? process.env,
      ...(options.skillDetectTunnel !== undefined
        ? { detectTunnel: options.skillDetectTunnel }
        : {}),
    })
    if (!endpoint.ok) {
      if ('cancelled' in endpoint) {
        return emitResult(
          context.io,
          {
            status: 'cancelled',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
          },
          {
            json: context.options.json === true,
            humanLines: ['Cancelled. No changes were made.'],
            nonInteractive: !context.interactive,
          },
        )
      }
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: { code: endpoint.code, message: endpoint.message },
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }
    applyEndpointToRaw(candidate, endpoint.endpointUrl)
    applySslCertificateToRaw(candidate, sslCertificateType)

    const planLines = deployPlanLines({
      mode: state.mode,
      action:
        existingSkillId === undefined
          ? 'create a new development-stage skill'
          : `update skill ${existingSkillId}`,
      ...(existingSkillId !== undefined ? { skillId: existingSkillId } : {}),
      ...(configuredVendorId !== undefined
        ? { vendorId: configuredVendorId }
        : {}),
      profile: runtime.profile,
      endpointUrl: endpoint.endpointUrl,
      sslCertificateType,
      enabledLocales: rawSettings(candidate).enabledLocales,
      configPath: context.paths.configPath,
      skillPackagePath: context.paths.skillPackagePath,
    })

    if (context.interactive && context.options.yes !== true) {
      if (context.prompt === null) {
        return emitResult(
          context.io,
          {
            status: 'needs_confirmation',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
            nextSteps: ['Re-run with --yes to deploy this plan.'],
          },
          { json: context.options.json === true, nonInteractive: true },
        )
      }
      context.prompt.note(planLines.join('\n'), 'Deployment plan')
      const approved = await context.prompt.confirm({
        message:
          'Deploy this skill to your Amazon developer account and enable testing?',
        initialValue: false,
      })
      if (approved !== true) {
        return emitResult(
          context.io,
          {
            status: 'cancelled',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
          },
          {
            json: context.options.json === true,
            humanLines: ['Cancelled. No changes were made.'],
            nonInteractive: !context.interactive,
          },
        )
      }
    } else if (!context.interactive && context.options.yes !== true) {
      return emitResult(
        context.io,
        {
          status: 'needs_confirmation',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          nextSteps: ['Re-run with --yes to deploy this plan.'],
        },
        { json: context.options.json === true, nonInteractive: true },
      )
    } else if (!context.interactive) {
      emitPlan(context.io, planLines, { json: context.options.json === true })
    }

    const ui = skillUiFor(
      context.prompt,
      context.io,
      context.options.json === true,
    )
    const ready = await ensureAskReady({
      binary: runtime.binary,
      profile: runtime.profile,
      env: options.skillEnv ?? process.env,
      prompt: context.prompt,
      interactive: context.interactive,
      yes: context.options.yes === true,
      noBrowser: noBrowserFor(options),
      ...(options.skillIsAvailable !== undefined
        ? { isAvailable: options.skillIsAvailable }
        : {}),
      ...(options.skillRunCommand !== undefined
        ? { runCommand: options.skillRunCommand }
        : {}),
      ...(options.skillPublisherFactory !== undefined
        ? { publisherFactory: options.skillPublisherFactory }
        : {}),
      ui,
    })
    if (!ready.ok) {
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: { code: ready.code, message: ready.message },
          ...(ready.vendors !== undefined
            ? { data: { vendors: ready.vendors } }
            : {}),
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }

    const vendor = await resolveVendorForDeploy({
      vendors: ready.vendors,
      ...(configuredVendorId !== undefined
        ? { vendorId: configuredVendorId }
        : {}),
      prompt: context.prompt,
      interactive: context.interactive,
      yes: context.options.yes === true,
    })
    if (!vendor.ok) {
      if ('cancelled' in vendor) {
        return emitResult(
          context.io,
          {
            status: 'cancelled',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
          },
          {
            json: context.options.json === true,
            humanLines: ['Cancelled. No changes were made.'],
            nonInteractive: !context.interactive,
          },
        )
      }
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: { code: vendor.code, message: vendor.message },
          ...(vendor.vendors !== undefined
            ? { data: { vendors: vendor.vendors } }
            : {}),
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }

    let result: DeploySkillResult
    try {
      result = await deploySkillPackage(ready.publisher, {
        settings: rawSettings(candidate),
        vendorId: vendor.vendorId,
        ...(existingSkillId !== undefined ? { existingSkillId } : {}),
        buildPollIntervalMs: runtime.buildPollIntervalMs,
        buildTimeoutMs: runtime.buildTimeoutMs,
        onStep: (step) => ui.info(step.message),
        ...(options.skillSleep !== undefined
          ? { sleep: options.skillSleep }
          : {}),
        ...(options.skillNow !== undefined ? { now: options.skillNow } : {}),
      })
    } catch (error) {
      return skillError(context, error)
    }

    applyDeployResultToRaw(candidate, result, runtime)
    let persisted
    try {
      const files = buildSkillPackageFiles(rawSettings(candidate))
      persisted = persistSkillDeployment({
        paths: context.paths,
        store: context.store,
        mode: state.mode,
        raw: candidate,
        ...(state.mode === 'config'
          ? { originalRaw: state.raw, configSha256: state.sha256 }
          : { setupState: state.state }),
        applicationId: result.skillId,
        files,
      })
    } catch (error) {
      return skillError(
        context,
        new ConfigError(
          error instanceof ConfigError ? error.code : 'SKILL_PERSIST_FAILED',
          `The skill ${result.skillId} was deployed, but local files could not be updated: ${(error as Error).message}`,
        ),
      )
    }

    const nextSteps =
      state.mode === 'setup'
        ? [
            `Expose the bridge: "tailscale funnel ${String(publicPort)}" or "cloudflared tunnel --url http://127.0.0.1:${String(publicPort)}".`,
            'Run "aata setup --resume" to capture the Alexa userId and Echo deviceId.',
          ]
        : [
            RESTART_REMINDER,
            'Test the skill from the Alexa Developer Console or an Echo.',
          ]
    const humanLines = [
      result.action === 'created'
        ? `Created Alexa skill ${result.skillId}.`
        : `Updated Alexa skill ${result.skillId}.`,
      `Endpoint: ${result.endpointUrl}`,
      `SSL certificate: ${result.sslCertificateType}`,
      `Locales: ${result.enabledLocales.join(', ')}`,
      'Testing: enabled (development stage)',
    ]
    return emitResult(
      context.io,
      {
        status: 'ready',
        actions: persisted.actions,
        changed: persisted.changed,
        configPath: context.paths.configPath,
        skillPackagePath:
          persisted.skillPackagePath ?? context.paths.skillPackagePath,
        ...(persisted.backupPaths.length > 0
          ? { backupPaths: persisted.backupPaths }
          : {}),
        nextSteps,
        data: {
          mode: state.mode,
          action: result.action,
          skillId: result.skillId,
          vendorId: result.vendorId,
          profile: runtime.profile,
          endpointUrl: result.endpointUrl,
          sslCertificateType: result.sslCertificateType,
          enabledLocales: result.enabledLocales,
          enabledForTesting: result.enabledForTesting,
          stage: 'development',
        },
      },
      {
        json: context.options.json === true,
        humanLines,
        nonInteractive: !context.interactive,
      },
    )
  } catch (error) {
    return skillError(context, error)
  }
}

function statusLines(
  report: SkillRemoteReport,
  state: { built: boolean; failed: boolean },
): string[] {
  const lines = [
    `Skill: ${report.skillId}`,
    `Manifest build: ${report.status.manifest.status}`,
    'Interaction models:',
  ]
  const locales = Object.keys(report.interactionModels).sort()
  if (locales.length === 0) {
    lines.push('  (none reported by Amazon)')
  } else {
    for (const locale of locales) {
      const model = report.interactionModels[locale]!
      const errors =
        model.errors.length > 0 ? ` (${model.errors.join('; ')})` : ''
      const invocation =
        model.invocationName !== undefined
          ? `, invocation "${model.invocationName}"`
          : ''
      lines.push(`  ${locale}: ${model.status}${invocation}${errors}`)
    }
  }
  lines.push(
    `Testing enablement: ${report.enabledForTesting ? 'enabled' : 'disabled'}`,
  )
  if (state.failed) {
    lines.push(
      'Warning: one or more builds failed. Fix the errors, then run "aata skill deploy".',
    )
  } else if (!state.built) {
    lines.push(
      'Warning: one or more builds are still in progress or missing. Re-run "aata skill status" shortly or run "aata skill deploy".',
    )
  }
  if (report.drift.length === 0) {
    lines.push('Drift: none (local and remote are in sync)')
  } else {
    lines.push(
      'Warning: remote drift detected. Run "aata skill deploy" to sync the skill.',
    )
    lines.push('Drift:')
    for (const item of report.drift) {
      lines.push(`  - ${item.message}`)
    }
  }
  return lines
}

export async function runSkillStatus(
  options: SkillCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    const state = loadSkillState(context)
    if (isCommandResult(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }
    if (state.applicationId === undefined) {
      return emitResult(
        context.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
          error: {
            code: 'SKILL_APPLICATION_ID_REQUIRED',
            message:
              'No Alexa applicationId is configured. Run "aata skill deploy" or complete the manual console steps first.',
          },
        },
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }

    const runtime = resolvePublishingRuntime(state.raw, {
      ...(options.binary !== undefined ? { binary: options.binary } : {}),
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
    })
    const publisher = publisherFor(options, runtime)
    const settings = rawSettings(state.raw)
    const report = await inspectSkillStatus(publisher, {
      skillId: state.applicationId,
      settings,
    })
    const failed =
      report.status.manifest.status === 'FAILED' ||
      Object.values(report.status.interactionModels).some(
        (model) => model.status === 'FAILED',
      )
    const inProgress =
      report.status.manifest.status === 'IN_PROGRESS' ||
      settings.enabledLocales.some(
        (locale) =>
          report.status.interactionModels[locale]?.status === 'IN_PROGRESS',
      )
    const built =
      report.status.manifest.status === 'SUCCEEDED' &&
      settings.enabledLocales.every((locale) => {
        const status = report.interactionModels[locale]?.status
        return status === 'SUCCEEDED' || status === 'PRESENT'
      })
    const code = failed ? 1 : 0
    const nextSteps: string[] = []
    if (failed) {
      nextSteps.push(
        'Fix the reported build errors, then run "aata skill deploy".',
      )
    } else {
      if (!built && inProgress) {
        nextSteps.push(
          'The skill is still building; re-run "aata skill status" shortly.',
        )
      }
      if (!report.inSync || (!built && !inProgress)) {
        nextSteps.push(
          'Run "aata skill deploy" to sync the remote skill with local settings.',
        )
      }
    }
    const result: CommandResult = {
      status: 'ready',
      actions: [],
      changed: false,
      configPath: context.paths.configPath,
      data: {
        report,
        inSync: report.inSync,
        built,
        enabledForTesting: report.enabledForTesting,
        failed,
      },
      ...(nextSteps.length > 0 ? { nextSteps } : {}),
    }
    emitResult(context.io, result, {
      json: context.options.json === true,
      humanLines: statusLines(report, { built, failed }),
      nonInteractive: !context.interactive,
    })
    return code
  } catch (error) {
    return skillError(context, error)
  }
}
