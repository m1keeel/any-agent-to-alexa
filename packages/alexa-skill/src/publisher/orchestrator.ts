import {
  AlexaEndpointUrlSchema,
  AlexaSslCertificateTypeSchema,
  defaultInvocationName,
  normalizeInvocationName,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import {
  buildSkillPackageFiles,
  isPlaceholderEndpointUrl,
  type SkillPackageSettings,
} from '../skill-package.js'
import {
  SkillPublisherError,
  type AlexaSkillPublisher,
  type DeploySkillInput,
  type DeploySkillResult,
  type DeploySkillStep,
  type InspectSkillInput,
  type RemoteInteractionModelState,
  type SkillDriftItem,
  type SkillRemoteReport,
  type SkillStatusSnapshot,
  type VendorSummary,
} from './contracts.js'

const DEFAULT_BUILD_POLL_INTERVAL_MS = 3000
const DEFAULT_BUILD_TIMEOUT_MS = 180_000

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

function endpointsMatch(
  left: string | undefined,
  right: string | undefined,
): boolean {
  return left === right
}

function expectedInvocationName(
  settings: SkillPackageSettings,
  locale: SupportedLocale,
): string {
  return normalizeInvocationName(
    settings.invocationNames[locale] ?? defaultInvocationName(locale),
  )
}

function formatBuildErrors(errors: readonly string[]): string {
  return errors.length === 0 ? '' : ` ${errors.join('; ')}`
}

function isActionablePublisherError(
  error: unknown,
): error is SkillPublisherError {
  return (
    error instanceof SkillPublisherError &&
    (error.code === 'ASK_NOT_INSTALLED' ||
      error.code === 'ASK_AUTH_REQUIRED' ||
      error.code === 'AMAZON_TOS_REQUIRED' ||
      error.code === 'VENDOR_AMBIGUOUS')
  )
}

function isLocalAskCliFailure(error: unknown): error is SkillPublisherError {
  if (
    !(error instanceof SkillPublisherError) ||
    error.code !== 'COMMAND_FAILED'
  ) {
    return false
  }
  return /unknown option|unknown command|unrecognized command|command not recognized|timed out|terminated by|did not return a skillId|did not return valid JSON|not valid JSON|unexpected command/i.test(
    error.message,
  )
}

function validateEndpointUrl(endpointUrl: string | undefined): string {
  if (
    endpointUrl === undefined ||
    endpointUrl.trim() === '' ||
    isPlaceholderEndpointUrl(endpointUrl)
  ) {
    throw new SkillPublisherError(
      'ENDPOINT_REQUIRED',
      'A public HTTPS endpoint ending in /alexa is required. Run "aata setup" or pass --endpoint-url.',
    )
  }
  const result = AlexaEndpointUrlSchema.safeParse(endpointUrl)
  if (!result.success) {
    throw new SkillPublisherError(
      'ENDPOINT_REQUIRED',
      result.error.issues[0]?.message ??
        'The endpoint must be an HTTPS URL ending in /alexa.',
    )
  }
  return endpointUrl
}

function resolveVendorId(
  vendors: readonly VendorSummary[],
  configuredVendorId: string | undefined,
): string {
  if (vendors.length === 0) {
    throw new SkillPublisherError(
      'AMAZON_TOS_REQUIRED',
      'No Amazon developer vendor profile was found. Open https://developer.amazon.com/ once to accept the Amazon Developer Services Agreement, then run "aata skill auth" again.',
    )
  }
  if (configuredVendorId !== undefined) {
    const match = vendors.find((vendor) => vendor.id === configuredVendorId)
    if (match === undefined) {
      throw new SkillPublisherError(
        'VENDOR_AMBIGUOUS',
        `Vendor ID "${configuredVendorId}" was not found. Pass --vendor-id with one of the listed vendors.`,
        { vendors: [...vendors] },
      )
    }
    return match.id
  }
  if (vendors.length === 1) {
    return vendors[0]!.id
  }
  throw new SkillPublisherError(
    'VENDOR_AMBIGUOUS',
    `Multiple Amazon vendor IDs are available (${vendors
      .map((vendor) => vendor.id)
      .join(', ')}). Pass --vendor-id to choose one.`,
    { vendors: [...vendors] },
  )
}

async function pollManifestBuild(
  publisher: AlexaSkillPublisher,
  skillId: string,
  options: {
    intervalMs: number
    timeoutMs: number
    sleep: (milliseconds: number) => Promise<void>
    now: () => number
  },
): Promise<void> {
  const deadline = options.now() + options.timeoutMs
  for (;;) {
    const status = await publisher.getSkillStatus(skillId)
    if (status.manifest.status === 'SUCCEEDED') {
      return
    }
    if (status.manifest.status === 'FAILED') {
      throw new SkillPublisherError(
        'MANIFEST_UPDATE_FAILED',
        `Amazon rejected the skill manifest.${formatBuildErrors(status.manifest.errors)}`,
      )
    }
    if (options.now() >= deadline) {
      throw new SkillPublisherError(
        'MODEL_BUILD_TIMEOUT',
        `The skill manifest build did not finish within ${String(options.timeoutMs)} ms.`,
      )
    }
    await options.sleep(options.intervalMs)
  }
}

async function pollModelBuilds(
  publisher: AlexaSkillPublisher,
  skillId: string,
  locales: readonly SupportedLocale[],
  options: {
    intervalMs: number
    timeoutMs: number
    sleep: (milliseconds: number) => Promise<void>
    now: () => number
  },
): Promise<void> {
  const deadline = options.now() + options.timeoutMs
  for (;;) {
    const status = await publisher.getSkillStatus(skillId)
    if (status.manifest.status === 'FAILED') {
      throw new SkillPublisherError(
        'MANIFEST_UPDATE_FAILED',
        `Amazon rejected the skill manifest.${formatBuildErrors(status.manifest.errors)}`,
      )
    }
    const failures: string[] = []
    for (const locale of locales) {
      const model = status.interactionModels[locale]
      if (model?.status === 'FAILED') {
        failures.push(`${locale}:${formatBuildErrors(model.errors)}`)
      }
    }
    if (failures.length > 0) {
      throw new SkillPublisherError(
        'MODEL_BUILD_FAILED',
        `Amazon rejected one or more interaction models: ${failures.join(', ')}`,
      )
    }
    const allBuilt =
      status.manifest.status === 'SUCCEEDED' &&
      locales.every(
        (locale) => status.interactionModels[locale]?.status === 'SUCCEEDED',
      )
    if (allBuilt) {
      return
    }
    if (options.now() >= deadline) {
      throw new SkillPublisherError(
        'MODEL_BUILD_TIMEOUT',
        `Interaction model builds did not finish within ${String(options.timeoutMs)} ms.`,
      )
    }
    await options.sleep(options.intervalMs)
  }
}

/**
 * Creates or updates a development-stage skill, uploads every enabled locale,
 * waits for builds, and enables testing. Only non-destructive development-stage
 * operations are performed.
 */
export async function deploySkillPackage(
  publisher: AlexaSkillPublisher,
  input: DeploySkillInput,
): Promise<DeploySkillResult> {
  const onStep = (step: DeploySkillStep): void => {
    input.onStep?.(step)
  }
  onStep({ name: 'validate', message: 'Validating endpoint and skill package' })
  const endpointUrl = validateEndpointUrl(input.settings.endpointUrl)
  const sslResult = AlexaSslCertificateTypeSchema.safeParse(
    input.settings.sslCertificateType ?? 'Wildcard',
  )
  if (!sslResult.success) {
    throw new SkillPublisherError(
      'COMMAND_FAILED',
      'sslCertificateType must be "Wildcard" or "Trusted".',
    )
  }
  const sslCertificateType = sslResult.data

  let files: Map<string, string>
  try {
    files = buildSkillPackageFiles({
      ...input.settings,
      endpointUrl,
      sslCertificateType,
    })
  } catch (error) {
    throw new SkillPublisherError(
      'MANIFEST_UPDATE_FAILED',
      `The local skill package is invalid: ${(error as Error).message}`,
    )
  }
  const manifestJson = files.get('skill.json')
  if (manifestJson === undefined) {
    throw new SkillPublisherError(
      'MANIFEST_UPDATE_FAILED',
      'The local skill package is missing skill.json',
    )
  }

  onStep({
    name: 'auth',
    message: 'Checking ask-cli authentication and vendor profile',
  })
  const vendors = await publisher.listVendors()
  const vendorId = resolveVendorId(vendors, input.vendorId)

  const action = input.existingSkillId === undefined ? 'created' : 'updated'
  let skillId: string
  try {
    if (input.existingSkillId === undefined) {
      onStep({ name: 'manifest', message: 'Creating the Alexa skill' })
      const created = await publisher.createSkill(vendorId, manifestJson)
      skillId = created.skillId
    } else {
      onStep({
        name: 'manifest',
        message: `Updating manifest for ${input.existingSkillId}`,
      })
      skillId = input.existingSkillId
      await publisher.updateManifest(skillId, manifestJson)
    }
  } catch (error) {
    if (isActionablePublisherError(error) || isLocalAskCliFailure(error)) {
      throw error
    }
    throw new SkillPublisherError(
      'MANIFEST_UPDATE_FAILED',
      `Amazon rejected the skill manifest: ${(error as Error).message}`,
    )
  }

  const intervalMs = input.buildPollIntervalMs ?? DEFAULT_BUILD_POLL_INTERVAL_MS
  const timeoutMs = input.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
  const sleep = input.sleep ?? defaultSleep
  const now = input.now ?? Date.now
  const pollOptions = { intervalMs, timeoutMs, sleep, now }

  onStep({ name: 'manifest', message: 'Waiting for the manifest build' })
  await pollManifestBuild(publisher, skillId, pollOptions)

  onStep({ name: 'models', message: 'Uploading interaction models' })
  for (const locale of input.settings.enabledLocales) {
    onStep({
      name: 'models',
      message: `Uploading interaction model for ${locale}`,
    })
    const modelJson = files.get(`interactionModels/custom/${locale}.json`)
    if (modelJson === undefined) {
      throw new SkillPublisherError(
        'MODEL_BUILD_FAILED',
        `The local skill package is missing the ${locale} interaction model`,
      )
    }
    try {
      await publisher.updateInteractionModel(skillId, locale, modelJson)
    } catch (error) {
      if (isActionablePublisherError(error) || isLocalAskCliFailure(error)) {
        throw error
      }
      throw new SkillPublisherError(
        'MODEL_BUILD_FAILED',
        `Could not upload the ${locale} interaction model: ${(error as Error).message}`,
      )
    }
  }
  onStep({
    name: 'models',
    message: 'Waiting for interaction model builds',
  })
  await pollModelBuilds(
    publisher,
    skillId,
    input.settings.enabledLocales,
    pollOptions,
  )

  onStep({
    name: 'enablement',
    message: 'Enabling the skill for testing',
  })
  try {
    await publisher.enableForTesting(skillId)
  } catch (error) {
    if (isActionablePublisherError(error) || isLocalAskCliFailure(error)) {
      throw error
    }
    throw new SkillPublisherError(
      'ENABLEMENT_FAILED',
      `Could not enable the skill for testing: ${(error as Error).message}`,
    )
  }

  onStep({ name: 'done', message: 'Alexa skill deployment finished' })
  return {
    action,
    skillId,
    vendorId,
    endpointUrl,
    sslCertificateType,
    enabledLocales: [...input.settings.enabledLocales],
    enabledForTesting: true,
  }
}

export async function inspectSkillStatus(
  publisher: AlexaSkillPublisher,
  input: InspectSkillInput,
): Promise<SkillRemoteReport> {
  const status: SkillStatusSnapshot = await publisher.getSkillStatus(
    input.skillId,
  )
  const enabledForTesting = await publisher.getEnablementStatus(input.skillId)
  const manifest = await publisher.getManifestSummary(input.skillId)

  const interactionModels: Record<string, RemoteInteractionModelState> = {}
  for (const [locale, snapshot] of Object.entries(status.interactionModels)) {
    interactionModels[locale] = { ...snapshot }
  }
  const drift: SkillDriftItem[] = []
  const manifestSucceeded = status.manifest.status === 'SUCCEEDED'
  const hasUnfinishedModelBuild = Object.values(status.interactionModels).some(
    (model) => model.status === 'IN_PROGRESS' || model.status === 'FAILED',
  )
  for (const locale of input.settings.enabledLocales) {
    if (!manifest.locales.includes(locale)) {
      continue
    }
    const invocationName = await publisher.getInteractionModelInvocationName(
      input.skillId,
      locale,
    )
    const reported = interactionModels[locale]
    const snapshot: RemoteInteractionModelState = reported ?? {
      // get-skill-status can omit interaction models for console-built skills;
      // a confirmed remote model is present when no build is still failing/pending.
      status:
        invocationName !== undefined &&
        manifestSucceeded &&
        !hasUnfinishedModelBuild
          ? 'PRESENT'
          : 'UNKNOWN',
      errors: [],
    }
    interactionModels[locale] = {
      ...snapshot,
      ...(invocationName !== undefined ? { invocationName } : {}),
    }
    if (invocationName === undefined) {
      drift.push({
        kind: 'interactionModel',
        locale,
        message: `Interaction model for ${locale} is missing remotely; run "aata skill deploy" to upload it.`,
      })
    }
  }

  if (!endpointsMatch(input.settings.endpointUrl, manifest.endpointUrl)) {
    drift.push({
      kind: 'endpointUrl',
      message: `Endpoint is "${manifest.endpointUrl ?? '(not configured)'}" remotely; expected "${input.settings.endpointUrl ?? '(not configured)'}".`,
      ...(input.settings.endpointUrl !== undefined
        ? { expected: input.settings.endpointUrl }
        : {}),
      ...(manifest.endpointUrl !== undefined
        ? { actual: manifest.endpointUrl }
        : {}),
    })
  }

  const expectedSsl = input.settings.sslCertificateType ?? 'Wildcard'
  if (manifest.sslCertificateType !== expectedSsl) {
    drift.push({
      kind: 'sslCertificateType',
      message: `SSL certificate type is "${manifest.sslCertificateType ?? '(missing)'}" remotely; expected "${expectedSsl}".`,
      expected: expectedSsl,
      ...(manifest.sslCertificateType !== undefined
        ? { actual: manifest.sslCertificateType }
        : {}),
    })
  }

  const expectedLocales: string[] = [...input.settings.enabledLocales].sort()
  const remoteLocales = [...manifest.locales].sort()
  for (const locale of expectedLocales) {
    if (!remoteLocales.includes(locale)) {
      drift.push({
        kind: 'missingLocale',
        locale,
        message: `Locale ${locale} is enabled locally but missing remotely.`,
      })
    }
  }
  for (const locale of remoteLocales) {
    if (!expectedLocales.includes(locale)) {
      drift.push({
        kind: 'extraLocale',
        locale,
        message: `Locale ${locale} exists remotely but is not enabled locally.`,
      })
    }
  }

  for (const locale of input.settings.enabledLocales) {
    if (!remoteLocales.includes(locale)) {
      continue
    }
    const remoteInvocation = interactionModels[locale]?.invocationName
    const expectedInvocation = expectedInvocationName(input.settings, locale)
    if (remoteInvocation !== expectedInvocation) {
      drift.push({
        kind: 'invocationName',
        locale,
        message: `Invocation name for ${locale} is "${remoteInvocation ?? '(missing)'}" remotely; expected "${expectedInvocation}".`,
        expected: expectedInvocation,
        ...(remoteInvocation !== undefined ? { actual: remoteInvocation } : {}),
      })
    }
  }

  if (!enabledForTesting) {
    drift.push({
      kind: 'enablement',
      message: 'The skill is not enabled for testing in the development stage.',
    })
  }

  return {
    skillId: input.skillId,
    status,
    enabledForTesting,
    manifest,
    interactionModels,
    drift,
    inSync: drift.length === 0,
  }
}
