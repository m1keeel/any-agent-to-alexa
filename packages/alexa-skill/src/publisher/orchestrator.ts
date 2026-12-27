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
  type RemoteLanguageModel,
  type SkillDriftItem,
  type SkillRemoteReport,
  type SkillStatusSnapshot,
  type VendorSummary,
} from './contracts.js'

const DEFAULT_BUILD_POLL_INTERVAL_MS = 3000
const DEFAULT_BUILD_TIMEOUT_MS = 180_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface CanonicalLanguageModelSlot {
  name: string
  type: string
}

interface CanonicalLanguageModelIntent {
  name: string
  slots: CanonicalLanguageModelSlot[]
  samples: string[]
}

interface CanonicalLanguageModelType {
  name: string
  values: string[]
}

interface CanonicalLanguageModel {
  intents: CanonicalLanguageModelIntent[]
  types: CanonicalLanguageModelType[]
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.trim()
  }
  if (Array.isArray(value)) {
    return value
      .map(canonicalizeJsonValue)
      .sort((left, right) =>
        compareStrings(JSON.stringify(left), JSON.stringify(right)),
      )
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([key, entry]) => [key, canonicalizeJsonValue(entry)]),
    )
  }
  return value
}

function canonicalTypeValues(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const values = new Set<string>()
  for (const entry of value) {
    const serialized = JSON.stringify(canonicalizeJsonValue(entry))
    if (serialized !== undefined) {
      values.add(serialized)
    }
  }
  return [...values].sort(compareStrings)
}

function canonicalIntents(value: unknown): CanonicalLanguageModelIntent[] {
  if (!Array.isArray(value)) {
    return []
  }
  const intents: CanonicalLanguageModelIntent[] = []
  for (const candidate of value) {
    if (!isRecord(candidate)) {
      continue
    }
    const name = candidate['name']
    if (typeof name !== 'string') {
      continue
    }
    const slots: CanonicalLanguageModelSlot[] = []
    if (Array.isArray(candidate['slots'])) {
      for (const slot of candidate['slots']) {
        if (!isRecord(slot)) {
          continue
        }
        const slotName = slot['name']
        const slotType = slot['type']
        if (typeof slotName === 'string' && typeof slotType === 'string') {
          slots.push({ name: slotName, type: slotType })
        }
      }
    }
    slots.sort(
      (left, right) =>
        compareStrings(left.name, right.name) ||
        compareStrings(left.type, right.type),
    )
    const samples = new Set<string>()
    if (Array.isArray(candidate['samples'])) {
      for (const sample of candidate['samples']) {
        if (typeof sample !== 'string') {
          continue
        }
        const trimmed = sample.trim()
        if (trimmed !== '') {
          samples.add(trimmed)
        }
      }
    }
    intents.push({
      name,
      slots,
      samples: [...samples].sort(compareStrings),
    })
  }
  return intents.sort((left, right) => compareStrings(left.name, right.name))
}

function canonicalTypes(value: unknown): CanonicalLanguageModelType[] {
  if (!Array.isArray(value)) {
    return []
  }
  const types: CanonicalLanguageModelType[] = []
  for (const candidate of value) {
    if (!isRecord(candidate)) {
      continue
    }
    const name = candidate['name']
    if (typeof name !== 'string') {
      continue
    }
    types.push({
      name,
      values: canonicalTypeValues(candidate['values']),
    })
  }
  return types.sort((left, right) => compareStrings(left.name, right.name))
}

// Amazon adds managed metadata and omits empty arrays; normalize only the
// semantic intent/type fields before comparing remote and local models.
function canonicalLanguageModel(value: unknown): CanonicalLanguageModel {
  const model = isRecord(value) ? value : {}
  return {
    intents: canonicalIntents(model['intents']),
    types: canonicalTypes(model['types']),
  }
}

function describeSlotMismatch(
  local: CanonicalLanguageModelIntent,
  remote: CanonicalLanguageModelIntent,
): string {
  const localSlots = new Map(local.slots.map((slot) => [slot.name, slot.type]))
  const remoteSlots = new Map(
    remote.slots.map((slot) => [slot.name, slot.type]),
  )
  const details: string[] = []
  for (const [name, type] of localSlots) {
    const remoteType = remoteSlots.get(name)
    if (remoteType === undefined) {
      details.push(`missing slot ${name}`)
    } else if (remoteType !== type) {
      details.push(`slot ${name} type ${remoteType} remote vs ${type} local`)
    }
  }
  for (const name of remoteSlots.keys()) {
    if (!localSlots.has(name)) {
      details.push(`extra slot ${name}`)
    }
  }
  return `${local.name} ${details.length > 0 ? details.join(', ') : 'slots differ'}`
}

function describeLanguageModelDiff(
  local: CanonicalLanguageModel,
  remote: CanonicalLanguageModel,
): string | undefined {
  const parts: string[] = []
  const localIntents = new Map(
    local.intents.map((intent) => [intent.name, intent]),
  )
  const remoteIntents = new Map(
    remote.intents.map((intent) => [intent.name, intent]),
  )
  const missingIntents = local.intents
    .filter((intent) => !remoteIntents.has(intent.name))
    .map((intent) => intent.name)
  const extraIntents = remote.intents
    .filter((intent) => !localIntents.has(intent.name))
    .map((intent) => intent.name)
  if (missingIntents.length > 0) {
    parts.push(`missing intents: ${missingIntents.join(', ')}`)
  }
  if (extraIntents.length > 0) {
    parts.push(`extra intents: ${extraIntents.join(', ')}`)
  }
  for (const localIntent of local.intents) {
    const remoteIntent = remoteIntents.get(localIntent.name)
    if (remoteIntent === undefined) {
      continue
    }
    if (
      JSON.stringify(localIntent.slots) !== JSON.stringify(remoteIntent.slots)
    ) {
      parts.push(describeSlotMismatch(localIntent, remoteIntent))
    }
    if (
      JSON.stringify(localIntent.samples) !==
      JSON.stringify(remoteIntent.samples)
    ) {
      if (localIntent.samples.length !== remoteIntent.samples.length) {
        parts.push(
          `${localIntent.name} samples: ${String(remoteIntent.samples.length)} remote vs ${String(localIntent.samples.length)} local`,
        )
      } else {
        parts.push(`${localIntent.name} samples differ`)
      }
    }
  }
  const localTypes = new Map(local.types.map((type) => [type.name, type]))
  const remoteTypes = new Map(remote.types.map((type) => [type.name, type]))
  const missingTypes = local.types
    .filter((type) => !remoteTypes.has(type.name))
    .map((type) => type.name)
  const extraTypes = remote.types
    .filter((type) => !localTypes.has(type.name))
    .map((type) => type.name)
  if (missingTypes.length > 0) {
    parts.push(`missing types: ${missingTypes.join(', ')}`)
  }
  if (extraTypes.length > 0) {
    parts.push(`extra types: ${extraTypes.join(', ')}`)
  }
  for (const localType of local.types) {
    const remoteType = remoteTypes.get(localType.name)
    if (remoteType === undefined) {
      continue
    }
    if (
      JSON.stringify(localType.values) !== JSON.stringify(remoteType.values)
    ) {
      parts.push(`${localType.name} values differ`)
    }
  }
  return parts.length > 0 ? parts.join('; ') : undefined
}

function projectLocalLanguageModels(
  settings: SkillPackageSettings,
): Map<SupportedLocale, CanonicalLanguageModel> | undefined {
  try {
    const files = buildSkillPackageFiles({
      enabledLocales: settings.enabledLocales,
      defaultLocale: settings.defaultLocale,
      invocationNames: settings.invocationNames,
    })
    const models = new Map<SupportedLocale, CanonicalLanguageModel>()
    for (const locale of settings.enabledLocales) {
      const raw = files.get(`interactionModels/custom/${locale}.json`)
      if (raw === undefined) {
        continue
      }
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) {
        continue
      }
      const interactionModel = parsed['interactionModel']
      if (!isRecord(interactionModel)) {
        continue
      }
      const languageModel = interactionModel['languageModel']
      if (!isRecord(languageModel)) {
        continue
      }
      models.set(locale, canonicalLanguageModel(languageModel))
    }
    return models
  } catch {
    return undefined
  }
}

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
  const hasInProgressEnabledModel = input.settings.enabledLocales.some(
    (locale) => status.interactionModels[locale]?.status === 'IN_PROGRESS',
  )
  const localLanguageModels = projectLocalLanguageModels(input.settings)
  for (const locale of input.settings.enabledLocales) {
    if (!manifest.locales.includes(locale)) {
      continue
    }
    let remoteLanguageModel: RemoteLanguageModel | undefined
    let invocationName: string | undefined
    if (typeof publisher.getInteractionModel === 'function') {
      remoteLanguageModel = await publisher.getInteractionModel(
        input.skillId,
        locale,
      )
      invocationName = remoteLanguageModel?.invocationName
    } else {
      invocationName = await publisher.getInteractionModelInvocationName(
        input.skillId,
        locale,
      )
    }
    const reported = interactionModels[locale]
    const snapshot: RemoteInteractionModelState = reported ?? {
      // get-skill-status can omit interaction models for console-built skills.
      // Keep enabled locales conservative while another enabled model is building.
      status:
        invocationName !== undefined &&
        manifestSucceeded &&
        !hasInProgressEnabledModel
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
    if (remoteLanguageModel !== undefined) {
      const localLanguageModel = localLanguageModels?.get(locale)
      if (localLanguageModel !== undefined) {
        const summary = describeLanguageModelDiff(
          localLanguageModel,
          canonicalLanguageModel(remoteLanguageModel),
        )
        if (summary !== undefined) {
          drift.push({
            kind: 'interactionModel',
            locale,
            message: `Interaction model for ${locale} is out of sync (${summary}); run "aata skill deploy" to update it.`,
          })
        }
      }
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
