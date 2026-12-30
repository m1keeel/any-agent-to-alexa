import {
  AlexaEndpointUrlSchema,
  ConfigError,
  normalizeAlexaEndpointUrl,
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
  type RemoteSkillSummary,
  type SkillRemoteReport,
} from '@any-agent-alexa/alexa-skill'
import {
  createCommandContext,
  emitPlan,
  emitResult,
  formatAataCommand,
  runEditableMutation,
  type CommandContext,
  type CommandOptions,
  type CommandResult,
} from './common.js'
import {
  applyDeployResultToRaw,
  applyEndpointToRaw,
  applySslCertificateToRaw,
  defaultPublisherFactory,
  endpointNormalizationNotice,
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
import {
  isEditableState,
  loadEditableState,
  type EditableState,
} from '../config/editable-state.js'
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

export interface SkillListCommandOptions extends SkillCommandOptions {
  vendorId?: string
}

export interface SkillDeployCommandOptions extends SkillCommandOptions {
  endpointUrl?: string
  sslCert?: string
  vendorId?: string
  skillId?: string
}

export interface SkillConfigureCommandOptions extends SkillCommandOptions {
  endpointUrl?: string
  sslCert?: string
  skillId?: string
  regeneratePackage?: boolean
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function loadSkillState(
  context: CommandContext,
): EditableState | CommandResult {
  return loadEditableState(context)
}

function skillApplicationId(state: EditableState): string | undefined {
  return state.mode === 'config'
    ? state.config.alexa.applicationId
    : state.applicationId
}

const RE_PAIR_WARNING =
  'Warning: Alexa userIds are unique per skill. Your existing allowedUserIds were paired with a different skill and will be rejected (HTTP 403) until you re-pair.'

function rePairNextStep(configPath: string): string {
  return `Re-pair your Alexa userId for the new skill: run "${formatAataCommand('setup pair --timeout 180', configPath)}" and add it with "${formatAataCommand('security users add <userId>', configPath)}".`
}

const SKILL_NOT_FOUND_PATTERN =
  /\b404\b|not found|does not exist|no such (resource|model|skill|enablement)|enablement.{0,40}(not found|not enabled)/i

function isSkillNotFoundError(error: unknown): boolean {
  if (
    error instanceof SkillPublisherError &&
    (error.code === 'ASK_AUTH_REQUIRED' ||
      error.code === 'ASK_NOT_INSTALLED' ||
      error.code === 'AMAZON_TOS_REQUIRED')
  ) {
    return false
  }
  return SKILL_NOT_FOUND_PATTERN.test((error as Error).message ?? '')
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
    const state = loadSkillState(context)
    if (!isEditableState(state)) {
      if (state.error?.code !== 'CONFIG_OR_SETUP_REQUIRED') {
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

function skillListLines(
  vendorId: string,
  skills: readonly RemoteSkillSummary[],
): string[] {
  if (skills.length === 0) {
    return [`No development-stage Alexa skills found for vendor ${vendorId}.`]
  }
  const lines = [`Development-stage Alexa skills for vendor ${vendorId}:`]
  for (const skill of skills) {
    const names = Object.entries(skill.nameByLocale)
      .map(([locale, name]) => `${name} (${locale})`)
      .join(', ')
    lines.push(
      `- ${skill.skillId}: ${names === '' ? '(no name)' : names} (last updated ${skill.lastUpdated ?? 'unknown'})`,
    )
  }
  return lines
}

export async function runSkillList(
  options: SkillListCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    let raw: JsonRecord = {}
    const state = loadSkillState(context)
    if (!isEditableState(state)) {
      if (state.error?.code !== 'CONFIG_OR_SETUP_REQUIRED') {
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
      interactive: false,
      yes: true,
      noBrowser: noBrowserFor(options),
      healthcheckFirst: true,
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

    const requestedVendorId = options.vendorId?.trim()
    const configuredVendorId =
      requestedVendorId !== undefined && requestedVendorId !== ''
        ? requestedVendorId
        : runtime.vendorId
    const vendor = await resolveVendorForDeploy({
      vendors: ready.vendors,
      ...(configuredVendorId !== undefined
        ? { vendorId: configuredVendorId }
        : {}),
      prompt: context.prompt,
      interactive: context.interactive && context.options.json !== true,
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

    const skills = await ready.publisher.listSkills(vendor.vendorId)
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
          vendorId: vendor.vendorId,
          stage: 'development',
          skills,
        },
      },
      {
        json: context.options.json === true,
        humanLines: skillListLines(vendor.vendorId, skills),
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
      ? `After deploy: run "${formatAataCommand('setup --resume', plan.configPath)}" to pair the Echo.`
      : `After deploy: restart "${formatAataCommand('start', plan.configPath)}" and test from an Echo.`,
  ]
}

export async function runSkillDeploy(
  options: SkillDeployCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    const state = loadSkillState(context)
    if (!isEditableState(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }

    const previousSkillId = skillApplicationId(state)
    const previousAllowedUserIds =
      state.mode === 'config'
        ? [...state.config.alexa.allowedUserIds]
        : [...state.allowedUserIds]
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
        : skillApplicationId(state)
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
      let dryRunEndpoint = providedEndpoint
      let dryRunNotice: string | undefined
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
        const endpointResult = AlexaEndpointUrlSchema.safeParse(
          providedEndpoint.trim(),
        )
        if (!endpointResult.success) {
          const message =
            endpointResult.error.issues[0]?.message ??
            'The endpoint must be an HTTPS URL ending in /alexa.'
          return emitResult(
            context.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: context.paths.configPath,
              error: {
                code: /loopback/i.test(message)
                  ? 'ENDPOINT_INVALID'
                  : 'ENDPOINT_REQUIRED',
                message,
              },
            },
            {
              json: context.options.json === true,
              nonInteractive: !context.interactive,
            },
          )
        }
        dryRunEndpoint = normalizeAlexaEndpointUrl(endpointResult.data)
        dryRunNotice = endpointNormalizationNotice(
          providedEndpoint,
          dryRunEndpoint,
        )
      }
      const planLines = [
        ...deployPlanLines({
          mode: state.mode,
          action:
            existingSkillId === undefined
              ? 'create a new development-stage skill'
              : `update skill ${existingSkillId}`,
          ...(existingSkillId !== undefined
            ? { skillId: existingSkillId }
            : {}),
          ...(configuredVendorId !== undefined
            ? { vendorId: configuredVendorId }
            : {}),
          profile: runtime.profile,
          ...(dryRunEndpoint !== undefined
            ? { endpointUrl: dryRunEndpoint }
            : {}),
          sslCertificateType,
          enabledLocales: rawSettings(candidate).enabledLocales,
          configPath: context.paths.configPath,
          skillPackagePath: context.paths.skillPackagePath,
        }),
        ...(dryRunNotice !== undefined ? [dryRunNotice] : []),
      ]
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
              ...(dryRunEndpoint !== undefined
                ? { endpointUrl: dryRunEndpoint }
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
    const endpointNotice =
      endpointNormalizationNotice(providedEndpoint, endpoint.endpointUrl) ??
      endpoint.endpointNotice
    applyEndpointToRaw(candidate, endpoint.endpointUrl)
    applySslCertificateToRaw(candidate, sslCertificateType)

    const planLines = [
      ...deployPlanLines({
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
      }),
      ...(endpointNotice !== undefined ? [endpointNotice] : []),
    ]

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

    const rePairRecommended =
      state.mode === 'config' &&
      previousSkillId !== undefined &&
      previousSkillId !== result.skillId &&
      previousAllowedUserIds.length > 0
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
            ...(!context.interactive || context.options.json === true
              ? [
                  `Run "${formatAataCommand('setup pair --timeout 180 --json', context.paths.configPath)}" while triggering the skill from Alexa.`,
                  `After confirming the captured user, run "${formatAataCommand('setup --resume --user-id <id> --yes --json', context.paths.configPath)}".`,
                ]
              : [
                  `Run "${formatAataCommand('setup --resume', context.paths.configPath)}" to capture the Alexa userId and Echo deviceId.`,
                ]),
          ]
        : [
            `Restart "${formatAataCommand('start', context.paths.configPath)}" for the changes to take effect.`,
            'Test the skill from the Alexa Developer Console or an Echo.',
          ]
    if (rePairRecommended) {
      nextSteps.unshift(rePairNextStep(context.paths.configPath))
    }
    const humanLines = [
      result.action === 'created'
        ? `Created Alexa skill ${result.skillId}.`
        : `Updated Alexa skill ${result.skillId}.`,
      `Endpoint: ${result.endpointUrl}`,
      ...(endpointNotice !== undefined ? [endpointNotice] : []),
      `SSL certificate: ${result.sslCertificateType}`,
      `Locales: ${result.enabledLocales.join(', ')}`,
      'Testing: enabled (development stage)',
      ...(rePairRecommended ? [RE_PAIR_WARNING] : []),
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
          ...(rePairRecommended ? { rePairRecommended: true } : {}),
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

export async function runSkillConfigure(
  options: SkillConfigureCommandOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  try {
    const state = loadSkillState(context)
    if (!isEditableState(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }
    const hasAnyChange =
      options.endpointUrl !== undefined ||
      options.sslCert !== undefined ||
      options.skillId !== undefined ||
      options.regeneratePackage === true
    if (!hasAnyChange) {
      throw new ConfigError(
        'SKILL_CONFIGURE_NO_CHANGES',
        'Pass at least one of --endpoint-url, --ssl-cert, --skill-id, or --regenerate-package.',
      )
    }
    const previousSkillId = skillApplicationId(state)
    const previousAllowedUserIds =
      state.mode === 'config'
        ? [...state.config.alexa.allowedUserIds]
        : [...state.allowedUserIds]
    const candidate = cloneRecord(state.raw)
    const planLines: string[] = []
    let endpointNotice: string | undefined
    if (options.endpointUrl !== undefined) {
      if (isPlaceholderEndpointUrl(options.endpointUrl)) {
        throw new ConfigError('ENDPOINT_INVALID', PLACEHOLDER_ENDPOINT_MESSAGE)
      }
      const rawEndpoint = options.endpointUrl.trim()
      const parsed = AlexaEndpointUrlSchema.safeParse(rawEndpoint)
      if (!parsed.success) {
        throw new ConfigError(
          'ENDPOINT_INVALID',
          parsed.error.issues[0]?.message ?? 'Invalid endpointUrl.',
        )
      }
      const normalizedEndpoint = normalizeAlexaEndpointUrl(parsed.data)
      endpointNotice = endpointNormalizationNotice(
        rawEndpoint,
        normalizedEndpoint,
      )
      applyEndpointToRaw(candidate, normalizedEndpoint)
      planLines.push(`Set Alexa endpoint URL to ${normalizedEndpoint}.`)
      if (endpointNotice !== undefined) {
        planLines.push(endpointNotice)
      }
    }
    if (options.sslCert !== undefined) {
      const sslCertificateType = resolveSslCertificateType(options.sslCert)
      applySslCertificateToRaw(candidate, sslCertificateType)
      planLines.push(`Set SSL certificate type to ${sslCertificateType}.`)
    }
    let nextApplicationId =
      state.mode === 'setup' ? state.applicationId : undefined
    if (options.skillId !== undefined) {
      const skillId = options.skillId.trim()
      if (skillId === '') {
        throw new ConfigError(
          'SKILL_ID_INVALID',
          'Provide a non-empty Alexa Skill ID.',
        )
      }
      if (state.mode === 'config') {
        const alexa = record(candidate['alexa'])
        alexa['applicationId'] = skillId
        candidate['alexa'] = alexa
      } else {
        nextApplicationId = skillId
      }
      planLines.push(`Set Alexa applicationId to ${skillId}.`)
    }
    if (options.regeneratePackage === true) {
      planLines.push('Regenerate the local Alexa skill package.')
    }

    const alexaView = record(candidate['alexa'])
    const effectiveApplicationId =
      state.mode === 'config'
        ? typeof alexaView['applicationId'] === 'string'
          ? alexaView['applicationId']
          : undefined
        : nextApplicationId
    const rePairRecommended =
      previousSkillId !== undefined &&
      effectiveApplicationId !== undefined &&
      previousSkillId !== effectiveApplicationId &&
      previousAllowedUserIds.length > 0
    const rePairSteps = rePairRecommended
      ? [rePairNextStep(context.paths.configPath)]
      : []
    return await runEditableMutation({
      ctx: context,
      target: state,
      candidateRaw: candidate,
      ...(state.mode === 'setup' && nextApplicationId !== undefined
        ? { identity: { applicationId: nextApplicationId } }
        : {}),
      regenerateSkillPackage: true,
      forceSkillPackage: options.regeneratePackage === true,
      planLines,
      humanLines: [
        'Skill configuration updated.',
        ...(endpointNotice !== undefined ? [endpointNotice] : []),
        ...(rePairRecommended ? [RE_PAIR_WARNING] : []),
      ],
      nextSteps: [
        ...rePairSteps,
        `Run "${formatAataCommand('skill deploy', context.paths.configPath)}" to sync the skill with Amazon (or update the Alexa Developer Console manually).`,
        `Restart "${formatAataCommand('start', context.paths.configPath)}" for the changes to take effect.`,
      ],
      setupNextSteps: [
        ...rePairSteps,
        `Run "${formatAataCommand('skill deploy', context.paths.configPath)}" to sync the skill with Amazon (or import skill-package/ manually in the Alexa Developer Console).`,
        `Run "${formatAataCommand('setup pair', context.paths.configPath)}" to capture your Alexa user ID.`,
      ],
      requireConfirmation: false,
      successStatus: 'updated',
      skillPackagePath: context.paths.skillPackagePath,
      data: {
        mode: state.mode,
        ...(typeof alexaView['endpointUrl'] === 'string'
          ? { endpointUrl: alexaView['endpointUrl'] }
          : {}),
        ...(typeof alexaView['sslCertificateType'] === 'string'
          ? { sslCertificateType: alexaView['sslCertificateType'] }
          : {}),
        ...(effectiveApplicationId !== undefined
          ? { applicationId: effectiveApplicationId }
          : {}),
        ...(rePairRecommended ? { rePairRecommended: true } : {}),
      },
    })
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
    if (!isEditableState(state)) {
      return emitResult(context.io, state, {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      })
    }
    const applicationId = skillApplicationId(state)
    if (applicationId === undefined) {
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
    let report: SkillRemoteReport
    try {
      report = await inspectSkillStatus(publisher, {
        skillId: applicationId,
        settings,
      })
    } catch (error) {
      if (isSkillNotFoundError(error)) {
        return emitResult(
          context.io,
          {
            status: 'error',
            actions: [],
            changed: false,
            configPath: context.paths.configPath,
            error: {
              code: 'SKILL_NOT_FOUND',
              message: `Alexa skill "${applicationId}" was not found on your Amazon developer account (profile "${runtime.profile}"). Run "aata skill list" to see available skills or "aata skill deploy" to create it.`,
            },
          },
          {
            json: context.options.json === true,
            nonInteractive: !context.interactive,
          },
        )
      }
      throw error
    }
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
        `Fix the reported build errors, then run "${formatAataCommand('skill deploy', context.paths.configPath)}".`,
      )
    } else {
      if (!built && inProgress) {
        nextSteps.push(
          `The skill is still building; re-run "${formatAataCommand('skill status', context.paths.configPath)}" shortly.`,
        )
      }
      if (!report.inSync || (!built && !inProgress)) {
        nextSteps.push(
          `Run "${formatAataCommand('skill deploy', context.paths.configPath)}" to sync the remote skill with local settings.`,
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
