import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  AlexaEndpointUrlSchema,
  AlexaSslCertificateTypeSchema,
  InvocationNamesSchema,
  defaultInvocationName,
  normalizeInvocationName,
  SUPPORTED_LOCALES,
  type AlexaSslCertificateType,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import { getSkillPackageDir } from './skill-package-path.js'

export const SKILL_PACKAGE_ENDPOINT_PLACEHOLDER =
  'https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa'

const PLACEHOLDER_ENDPOINT_HOSTNAME = 'REPLACE_WITH_YOUR_TUNNEL_URL'

export function isPlaceholderEndpointUrl(value: string | undefined): boolean {
  if (value === undefined) {
    return false
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    return false
  }
  if (trimmed === SKILL_PACKAGE_ENDPOINT_PLACEHOLDER) {
    return true
  }
  try {
    return (
      new URL(trimmed).hostname.toUpperCase() === PLACEHOLDER_ENDPOINT_HOSTNAME
    )
  } catch {
    return false
  }
}

export interface SkillPackageSettings {
  enabledLocales: SupportedLocale[]
  defaultLocale: SupportedLocale
  invocationNames: Partial<Record<SupportedLocale, string>>
  endpointUrl?: string
  sslCertificateType?: AlexaSslCertificateType
}

export interface SkillPackageProjectionOptions {
  settings: SkillPackageSettings
  outputDir: string
  templateDir?: string
}

export interface SkillPackageProjection {
  settings: SkillPackageSettings
  templateDir: string
  files: Map<string, string>
}

type JsonRecord = Record<string, unknown>

const REQUIRED_INTENTS = [
  'AskAgentIntent',
  'SwitchContextIntent',
  'StartSwitchIntent',
  'SelectOptionIntent',
  'NewConversationIntent',
  'StatusIntent',
  'ResultIntent',
  'CancelIntent',
  'ConfirmPinIntent',
  'AMAZON.YesIntent',
  'AMAZON.NoIntent',
  'AMAZON.HelpIntent',
  'AMAZON.StopIntent',
  'AMAZON.CancelIntent',
  'AMAZON.FallbackIntent',
] as const

const MODEL_REQUIRED_INTENTS = new Set<string>(REQUIRED_INTENTS)

// SMAPI skill manifest category enumeration. Keep in sync with
// https://developer.amazon.com/en-US/docs/alexa/smapi/skill-manifest.html#category-enum
const SMAPI_SKILL_CATEGORIES = new Set<string>([
  'ALARMS_AND_CLOCKS',
  'ASTROLOGY',
  'BUSINESS_AND_FINANCE',
  'CALCULATORS',
  'CALENDARS_AND_REMINDERS',
  'CHILDRENS_EDUCATION_AND_REFERENCE',
  'CHILDRENS_GAMES',
  'CHILDRENS_LIFE_SKILLS',
  'CHILDRENS_MEDITATION_AND_MINDFULNESS',
  'CHILDRENS_MOVEMENT_AND_ACTIVITY',
  'CHILDRENS_MUSIC_AND_AUDIO',
  'CHILDRENS_NOVELTY_AND_HUMOR',
  'COMMUNICATION',
  'CONNECTED_CAR',
  'COOKING_AND_RECIPE',
  'CURRENCY_GUIDES_AND_CONVERTERS',
  'DATING',
  'DELIVERY_AND_TAKEOUT',
  'DEVICE_TRACKING',
  'DIET_AND_NUTRITION',
  'EDUCATION_AND_REFERENCE',
  'EVENT_FINDERS',
  'EXERCISE_AND_WORKOUT',
  'FASHION_AND_STYLE',
  'FLIGHT_FINDERS',
  'FRIENDS_AND_FAMILY',
  'GAME_INFO_AND_ACCESSORY',
  'GAMES',
  'HEALTH_INFORMATION_AND_HELP',
  'HEALTH_TRACKERS_AND_REMINDERS',
  'HOTEL_FINDERS',
  'KNOWLEDGE_AND_TRIVIA',
  'MOVIE_AND_TV_KNOWLEDGE_AND_TRIVIA',
  'MOVIE_INFO_AND_REVIEWS',
  'MOVIE_SHOWTIMES',
  'MUSIC_AND_AUDIO_ACCESSORIES',
  'MUSIC_AND_AUDIO_KNOWLEDGE_AND_TRIVIA',
  'MUSIC_INFO_REVIEWS_AND_RECOGNITION_SERVICE',
  'NAVIGATION_AND_TRIP_PLANNER',
  'NEWS',
  'NOVELTY',
  'ORGANIZERS_AND_ASSISTANTS',
  'PETS_AND_ANIMAL',
  'PODCAST',
  'PUBLIC_TRANSPORTATION',
  'RELIGION_AND_SPIRITUALITY',
  'RESTAURANT_BOOKING_INFO_AND_REVIEW',
  'SCHOOLS',
  'SCORE_KEEPING',
  'SELF_IMPROVEMENT',
  'SHOPPING',
  'SMART_HOME',
  'SOCIAL_NETWORKING',
  'SPORTS_GAMES',
  'SPORTS_NEWS',
  'STREAMING_SERVICE',
  'TAXI_AND_RIDESHARING',
  'TO_DO_LISTS_AND_NOTES',
  'TRANSLATORS',
  'TV_GUIDES',
  'UNIT_CONVERTERS',
  'WEATHER',
  'WINE_AND_BEVERAGE',
  'ZIP_CODE_LOOKUP',
])

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function recordAt(root: unknown, path: string[]): JsonRecord | null {
  let current: unknown = root
  for (const segment of path) {
    if (!isRecord(current)) {
      return null
    }
    current = current[segment]
  }
  return isRecord(current) ? current : null
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function readJsonFile(path: string): unknown {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(
      `Cannot read skill-package template ${path}: ${(error as Error).message}`,
    )
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Invalid JSON in skill-package template ${path}: ${(error as Error).message}`,
    )
  }
}

function invocationFor(
  settings: SkillPackageSettings,
  locale: SupportedLocale,
): string {
  const configured = settings.invocationNames[locale]
  return normalizeInvocationName(configured ?? defaultInvocationName(locale))
}

function examplePhrase(locale: SupportedLocale, invocation: string): string {
  return locale === 'en-US'
    ? `Alexa, open ${invocation}`
    : `Alexa, abre ${invocation}`
}

function validateSettings(settings: SkillPackageSettings): void {
  if (settings.enabledLocales.length === 0) {
    throw new Error('At least one enabled locale is required')
  }
  if (
    new Set(settings.enabledLocales).size !== settings.enabledLocales.length
  ) {
    throw new Error('enabledLocales must not contain duplicates')
  }
  for (const locale of settings.enabledLocales) {
    if (!SUPPORTED_LOCALES.includes(locale)) {
      throw new Error(`Unsupported locale: ${locale}`)
    }
  }
  if (!settings.enabledLocales.includes(settings.defaultLocale)) {
    throw new Error('defaultLocale must be included in enabledLocales')
  }
  for (const locale of Object.keys(settings.invocationNames)) {
    if (!settings.enabledLocales.includes(locale as SupportedLocale)) {
      throw new Error(`Invocation override for disabled locale: ${locale}`)
    }
  }
  const namesResult = InvocationNamesSchema.safeParse(settings.invocationNames)
  if (!namesResult.success) {
    throw new Error(
      `Invalid invocation name: ${namesResult.error.issues[0]?.message ?? 'unknown error'}`,
    )
  }
  if (settings.endpointUrl !== undefined) {
    const endpointResult = AlexaEndpointUrlSchema.safeParse(
      settings.endpointUrl,
    )
    if (!endpointResult.success) {
      throw new Error(
        `Invalid endpointUrl: ${endpointResult.error.issues[0]?.message ?? 'unknown error'}`,
      )
    }
  }
  if (settings.sslCertificateType !== undefined) {
    const sslResult = AlexaSslCertificateTypeSchema.safeParse(
      settings.sslCertificateType,
    )
    if (!sslResult.success) {
      throw new Error(
        `Invalid sslCertificateType: expected "Wildcard" or "Trusted"`,
      )
    }
  }
  for (const locale of settings.enabledLocales) {
    const invocation = invocationFor(settings, locale)
    if (invocation.length < 3 || invocation.length > 50) {
      throw new Error(
        `Invocation name for ${locale} must be between 3 and 50 characters`,
      )
    }
  }
}

function assertNoSlotSamples(
  locale: SupportedLocale,
  intent: JsonRecord,
): void {
  if (intent['samples'] !== undefined && !Array.isArray(intent['samples'])) {
    throw new Error(
      `interaction model ${locale}: intent samples must be an array`,
    )
  }
  const slots = intent['slots']
  if (slots === undefined) {
    return
  }
  if (!Array.isArray(slots)) {
    throw new Error(
      `interaction model ${locale}: intent slots must be an array`,
    )
  }
  for (const slot of slots) {
    if (
      !isRecord(slot) ||
      typeof slot['name'] !== 'string' ||
      typeof slot['type'] !== 'string'
    ) {
      throw new Error(`interaction model ${locale}: malformed slot`)
    }
    if (slot['samples'] !== undefined) {
      throw new Error(
        `interaction model ${locale}: ${String(intent['name'])}.${String(slot['name'])} must not declare samples`,
      )
    }
  }
}

function validateSearchQuerySamples(
  locale: SupportedLocale,
  intent: JsonRecord,
): void {
  const slots = intent['slots']
  if (!Array.isArray(slots)) {
    return
  }
  const phraseSlots = slots.filter(
    (slot) => isRecord(slot) && slot['type'] === 'AMAZON.SearchQuery',
  )
  if (phraseSlots.length === 0) {
    return
  }
  if (phraseSlots.length !== 1 || slots.length !== 1) {
    throw new Error(
      `interaction model ${locale}: ${String(intent['name'])} must have exactly one AMAZON.SearchQuery slot and no other slots`,
    )
  }
  const slotName = (phraseSlots[0] as JsonRecord)['name']
  if (typeof slotName !== 'string') {
    throw new Error(
      `interaction model ${locale}: SearchQuery slot is missing a name`,
    )
  }
  const samples = intent['samples']
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error(
      `interaction model ${locale}: ${String(intent['name'])} has no samples`,
    )
  }
  for (const sample of samples) {
    if (typeof sample !== 'string') {
      throw new Error(`interaction model ${locale}: samples must be strings`)
    }
    const slotNames = [...sample.matchAll(/\{([^}]+)\}/g)].map(
      (match) => match[1],
    )
    if (slotNames.length !== 1 || slotNames[0] !== slotName) {
      throw new Error(
        `interaction model ${locale}: sample "${sample}" in ${String(intent['name'])} must contain only {${slotName}}`,
      )
    }
    const firstToken = sample.split(/\s+/)[0]
    if (firstToken === `{${slotName}}`) {
      throw new Error(
        `interaction model ${locale}: sample "${sample}" must wrap the slot in a carrier phrase`,
      )
    }
    const carrier = sample
      .replaceAll(`{${slotName}}`, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .trim()
    if (carrier.length === 0) {
      throw new Error(
        `interaction model ${locale}: sample "${sample}" has no carrier phrase`,
      )
    }
  }
}

export function validateInteractionModel(
  locale: SupportedLocale,
  raw: unknown,
): void {
  const languageModel = recordAt(raw, ['interactionModel', 'languageModel'])
  if (languageModel === null) {
    throw new Error(
      `interaction model ${locale}: missing interactionModel.languageModel`,
    )
  }
  const invocationName = languageModel['invocationName']
  if (typeof invocationName !== 'string' || invocationName.trim() === '') {
    throw new Error(`interaction model ${locale}: missing invocationName`)
  }
  const intents = languageModel['intents']
  if (!Array.isArray(intents) || intents.length === 0) {
    throw new Error(
      `interaction model ${locale}: intents must be a non-empty array`,
    )
  }
  const names = new Set<string>()
  for (const intent of intents) {
    if (!isRecord(intent) || typeof intent['name'] !== 'string') {
      throw new Error(`interaction model ${locale}: malformed intent`)
    }
    names.add(intent['name'])
    assertNoSlotSamples(locale, intent)
    validateSearchQuerySamples(locale, intent)
  }
  for (const required of MODEL_REQUIRED_INTENTS) {
    if (!names.has(required)) {
      throw new Error(`interaction model ${locale}: missing intent ${required}`)
    }
  }
  const confirmPin = intents.find(
    (intent) => isRecord(intent) && intent['name'] === 'ConfirmPinIntent',
  )
  const pinSlots = isRecord(confirmPin) ? confirmPin['slots'] : undefined
  if (
    !Array.isArray(pinSlots) ||
    pinSlots.length !== 1 ||
    !isRecord(pinSlots[0]) ||
    pinSlots[0]['name'] !== 'pin' ||
    pinSlots[0]['type'] !== 'AMAZON.FOUR_DIGIT_NUMBER'
  ) {
    throw new Error(
      `interaction model ${locale}: ConfirmPinIntent must use the AMAZON.FOUR_DIGIT_NUMBER pin slot`,
    )
  }
  const types = languageModel['types']
  if (types !== undefined && !Array.isArray(types)) {
    throw new Error(`interaction model ${locale}: types must be an array`)
  }
}

export interface ValidatedSkillPackage {
  manifest: JsonRecord
  models: Map<SupportedLocale, JsonRecord>
}

export function validateSkillPackageFiles(
  files: ReadonlyMap<string, string>,
  settings?: SkillPackageSettings,
): ValidatedSkillPackage {
  const modelLocales = [...files.keys()]
    .filter(
      (path) =>
        path.startsWith('interactionModels/custom/') && path.endsWith('.json'),
    )
    .map((path) =>
      path.slice('interactionModels/custom/'.length, -'.json'.length),
    )
    .filter((locale): locale is SupportedLocale =>
      (SUPPORTED_LOCALES as readonly string[]).includes(locale),
    )
  const locales = settings?.enabledLocales ?? modelLocales
  const expected = new Set(['skill.json'])
  for (const locale of locales) {
    expected.add(`interactionModels/custom/${locale}.json`)
  }
  for (const path of files.keys()) {
    if (!expected.has(path)) {
      throw new Error(`Unexpected generated skill-package file: ${path}`)
    }
  }
  for (const path of expected) {
    if (!files.has(path)) {
      throw new Error(`Missing generated skill-package file: ${path}`)
    }
  }

  const manifest = JSON.parse(files.get('skill.json') ?? 'null') as unknown
  if (!isRecord(manifest)) {
    throw new Error('Generated skill.json is not a JSON object')
  }
  if (manifest['manifestVersion'] !== '1.0') {
    throw new Error('Generated skill.json has an unsupported manifestVersion')
  }
  const localesRecord = recordAt(manifest, ['publishingInformation', 'locales'])
  if (localesRecord === null) {
    throw new Error(
      'Generated skill.json is missing publishingInformation.locales',
    )
  }
  const category = recordAt(manifest, ['publishingInformation'])?.['category']
  if (typeof category !== 'string' || !SMAPI_SKILL_CATEGORIES.has(category)) {
    const value =
      typeof category === 'string'
        ? `"${category}"`
        : category === undefined
          ? '(missing)'
          : String(category)
    throw new Error(
      `Generated skill.json publishingInformation.category ${value} is not a valid SMAPI skill category`,
    )
  }
  const manifestLocales = Object.keys(localesRecord).sort()
  const enabledLocales = [...locales].sort()
  if (manifestLocales.join(',') !== enabledLocales.join(',')) {
    throw new Error(
      `Generated skill.json locales must be exactly ${enabledLocales.join(', ')}; got ${manifestLocales.join(', ')}`,
    )
  }
  const endpoint = recordAt(manifest, ['apis', 'custom', 'endpoint'])
  if (endpoint === null || typeof endpoint['uri'] !== 'string') {
    throw new Error('Generated skill.json is missing apis.custom.endpoint.uri')
  }
  const sslCertificateType = endpoint['sslCertificateType']
  if (sslCertificateType !== 'Wildcard' && sslCertificateType !== 'Trusted') {
    throw new Error(
      'Generated skill.json apis.custom.endpoint.sslCertificateType must be "Wildcard" or "Trusted"',
    )
  }
  if (settings !== undefined) {
    const expectedEndpoint =
      settings.endpointUrl ?? SKILL_PACKAGE_ENDPOINT_PLACEHOLDER
    if (endpoint['uri'] !== expectedEndpoint) {
      throw new Error(
        'Generated skill.json endpoint does not match the requested endpoint',
      )
    }
    const expectedSslCertificateType = settings.sslCertificateType ?? 'Wildcard'
    if (sslCertificateType !== expectedSslCertificateType) {
      throw new Error(
        'Generated skill.json sslCertificateType does not match the requested certificate type',
      )
    }
  }

  const models = new Map<SupportedLocale, JsonRecord>()
  for (const locale of locales) {
    const path = `interactionModels/custom/${locale}.json`
    const parsed = JSON.parse(files.get(path) ?? 'null') as unknown
    validateInteractionModel(locale, parsed)
    const languageModel = recordAt(parsed, [
      'interactionModel',
      'languageModel',
    ])
    if (languageModel === null) {
      throw new Error(`interaction model ${locale}: missing languageModel`)
    }
    if (settings !== undefined) {
      const expectedInvocation = invocationFor(settings, locale)
      if (languageModel['invocationName'] !== expectedInvocation) {
        throw new Error(
          `interaction model ${locale}: invocationName must be "${expectedInvocation}"`,
        )
      }
      const localeMeta = localesRecord[locale]
      const phrases = isRecord(localeMeta)
        ? localeMeta['examplePhrases']
        : undefined
      if (
        !Array.isArray(phrases) ||
        phrases.length === 0 ||
        phrases[0] !== examplePhrase(locale, expectedInvocation)
      ) {
        throw new Error(
          `Generated skill.json example phrase for ${locale} must use the invocation name`,
        )
      }
    }
    models.set(locale, parsed as JsonRecord)
  }
  return { manifest, models }
}

export function buildSkillPackageFiles(
  settings: SkillPackageSettings,
  templateDir: string = getSkillPackageDir(),
): Map<string, string> {
  validateSettings(settings)

  const manifest = readJsonFile(join(templateDir, 'skill.json'))
  if (!isRecord(manifest)) {
    throw new Error('skill.json template must be a JSON object')
  }
  const manifestCopy = clone(manifest)
  const publishing = recordAt(manifestCopy, ['publishingInformation'])
  if (publishing === null) {
    throw new Error('skill.json template is missing publishingInformation')
  }
  const templateLocales = publishing['locales']
  if (!isRecord(templateLocales)) {
    throw new Error(
      'skill.json template is missing publishingInformation.locales',
    )
  }

  const filteredLocales: JsonRecord = {}
  for (const locale of settings.enabledLocales) {
    const localeMeta = templateLocales[locale]
    if (!isRecord(localeMeta)) {
      throw new Error(
        `skill.json template is missing locale metadata for ${locale}`,
      )
    }
    const localeCopy = clone(localeMeta)
    const invocation = invocationFor(settings, locale)
    const phrases = localeCopy['examplePhrases']
    localeCopy['examplePhrases'] =
      Array.isArray(phrases) && phrases.length > 0
        ? [examplePhrase(locale, invocation), ...phrases.slice(1)]
        : [examplePhrase(locale, invocation)]
    filteredLocales[locale] = localeCopy
  }
  publishing['locales'] = filteredLocales

  const apis = recordAt(manifestCopy, ['apis'])
  if (apis === null) {
    throw new Error('skill.json template is missing apis')
  }
  const custom = recordAt(apis, ['custom'])
  if (custom === null) {
    throw new Error('skill.json template is missing apis.custom')
  }
  const endpoint = recordAt(custom, ['endpoint'])
  if (endpoint === null) {
    throw new Error('skill.json template is missing apis.custom.endpoint')
  }
  endpoint['uri'] = settings.endpointUrl ?? SKILL_PACKAGE_ENDPOINT_PLACEHOLDER
  endpoint['sslCertificateType'] = settings.sslCertificateType ?? 'Wildcard'

  const files = new Map<string, string>()
  files.set('skill.json', `${JSON.stringify(manifestCopy, null, 2)}\n`)

  for (const locale of settings.enabledLocales) {
    const templatePath = join(
      templateDir,
      'interactionModels',
      'custom',
      `${locale}.json`,
    )
    const model = readJsonFile(templatePath)
    if (!isRecord(model)) {
      throw new Error(
        `Interaction model template for ${locale} must be a JSON object`,
      )
    }
    const modelCopy = clone(model)
    const languageModel = recordAt(modelCopy, [
      'interactionModel',
      'languageModel',
    ])
    if (languageModel === null) {
      throw new Error(
        `Interaction model template for ${locale} is missing languageModel`,
      )
    }
    languageModel['invocationName'] = invocationFor(settings, locale)
    const relative = `interactionModels/custom/${locale}.json`
    files.set(relative, `${JSON.stringify(modelCopy, null, 2)}\n`)
  }

  validateSkillPackageFiles(files, settings)
  return files
}

export function writeSkillPackageFiles(
  files: ReadonlyMap<string, string>,
  outputDir: string,
  templateDir: string = getSkillPackageDir(),
): void {
  const absoluteOutput = resolve(outputDir)
  const absoluteTemplate = resolve(templateDir)
  if (absoluteOutput === absoluteTemplate) {
    throw new Error('Refusing to overwrite the bundled skill-package templates')
  }
  mkdirSync(absoluteOutput, { recursive: true })
  for (const [relative, contents] of files) {
    const target = join(absoluteOutput, ...relative.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents, { mode: 0o644 })
  }
  validateSkillPackageFiles(files)
}

/**
 * Projects the immutable ASK CLI v2 templates into an AATA-managed package.
 * `project()` is side-effect free; `write()` creates the output directory and
 * validates every generated JSON file.
 */
export class SkillPackageProjector {
  private readonly options: SkillPackageProjectionOptions

  constructor(options: SkillPackageProjectionOptions) {
    this.options = options
  }

  project(): SkillPackageProjection {
    const templateDir = this.options.templateDir ?? getSkillPackageDir()
    return {
      settings: this.options.settings,
      templateDir,
      files: buildSkillPackageFiles(this.options.settings, templateDir),
    }
  }

  write(): SkillPackageProjection {
    const projection = this.project()
    if (resolve(this.options.outputDir) === resolve(projection.templateDir)) {
      throw new Error(
        'Refusing to overwrite the bundled skill-package templates',
      )
    }
    rmSync(this.options.outputDir, { recursive: true, force: true })
    writeSkillPackageFiles(
      projection.files,
      this.options.outputDir,
      projection.templateDir,
    )
    return projection
  }

  static remove(outputDir: string): void {
    rmSync(outputDir, { recursive: true, force: true })
  }
}
