import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SupportedLocale } from '@any-agent-alexa/core'
import {
  SkillPublisherError,
  type AlexaSkillPublisher,
  type RemoteLanguageModel,
  type RemoteLanguageModelIntent,
  type RemoteLanguageModelType,
  type RemoteSkillManifestSummary,
  type RemoteSkillSummary,
  type SkillStatusSnapshot,
  type SmapiBuildState,
  type SmapiBuildStateSnapshot,
  type VendorSummary,
} from './contracts.js'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER_BYTES = 1024 * 1024
const MAX_ERROR_SUMMARY_CHARS = 300
const MAX_LIST_SKILLS_PAGES = 10

const AMAZON_TOS_MESSAGE =
  'No Amazon developer vendor profile was found. Open https://developer.amazon.com/ once to accept the Amazon Developer Services Agreement, then run "aata skill auth" again.'

const ASK_AUTH_MESSAGE =
  'ask-cli authentication is missing, expired, or the profile is not configured. Run "aata skill auth".'

export interface AskCliSkillPublisherOptions {
  binary?: string
  profile?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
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

function stringField(
  item: JsonRecord,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

function appendCapped(current: string, chunk: Buffer): string {
  if (current.length >= MAX_BUFFER_BYTES) {
    return current
  }
  const next = current + chunk.toString('utf8')
  return next.length > MAX_BUFFER_BYTES ? next.slice(0, MAX_BUFFER_BYTES) : next
}

function scrubSecrets(value: string): string {
  return value
    .replace(/authorization\s*:\s*\S+/gi, 'authorization: [redacted]')
    .replace(/\bbearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9_])["']?(authorization|token|cookie|refresh_token|access_token|id_token|client_secret|password|secret)["']?\s*[=:]\s*["']?[^"'\s,}]+["']?/gi,
      '$1=[redacted]',
    )
    .replace(/\bAtz[ar]\|[A-Za-z0-9._~+/=-]+/gi, '[redacted-lwa-token]')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripAnsi(value: string): string {
  // ask-cli can emit terminal styling; ANSI escapes must not break JSON parsing.
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
}

function parseJsonOutput(stdout: string): unknown {
  const trimmed = stripAnsi(stdout).trim()
  if (trimmed === '') {
    return undefined
  }
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Fall through to tolerant extraction.
  }
  const lines = trimmed.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? ''
    if (line === '') {
      continue
    }
    try {
      return JSON.parse(line) as unknown
    } catch {
      // Try the previous line.
    }
  }
  const objectStart = trimmed.indexOf('{')
  const arrayStart = trimmed.indexOf('[')
  const starts = [objectStart, arrayStart].filter((index) => index >= 0)
  if (starts.length === 0) {
    return undefined
  }
  const start = Math.min(...starts)
  const closing = trimmed[start] === '{' ? '}' : ']'
  const end = trimmed.lastIndexOf(closing)
  if (end <= start) {
    return undefined
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown
  } catch {
    return undefined
  }
}

function parseLanguageModelSlots(
  value: unknown,
): RemoteLanguageModelIntent['slots'] {
  if (!Array.isArray(value)) {
    return undefined
  }
  const slots: NonNullable<RemoteLanguageModelIntent['slots']> = []
  for (const candidate of value) {
    const item = record(candidate)
    const name = stringField(item, ['name'])
    const type = stringField(item, ['type'])
    if (name !== undefined && type !== undefined) {
      slots.push({ name, type })
    }
  }
  return slots
}

function parseStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      result.push(entry)
    }
  }
  return result
}

function parseRemoteLanguageModel(
  languageModel: JsonRecord,
): RemoteLanguageModel {
  const invocationName = stringField(languageModel, ['invocationName'])
  const intents: RemoteLanguageModelIntent[] = []
  if (Array.isArray(languageModel['intents'])) {
    for (const candidate of languageModel['intents']) {
      const item = record(candidate)
      const name = stringField(item, ['name'])
      if (name === undefined) {
        continue
      }
      const slots = parseLanguageModelSlots(item['slots'])
      const samples = parseStringList(item['samples'])
      intents.push({
        name,
        ...(slots !== undefined ? { slots } : {}),
        ...(samples !== undefined ? { samples } : {}),
      })
    }
  }
  const types: RemoteLanguageModelType[] = []
  if (Array.isArray(languageModel['types'])) {
    for (const candidate of languageModel['types']) {
      const item = record(candidate)
      const name = stringField(item, ['name'])
      if (name === undefined) {
        continue
      }
      types.push({
        name,
        ...(Array.isArray(item['values']) ? { values: item['values'] } : {}),
      })
    }
  }
  return {
    ...(invocationName !== undefined ? { invocationName } : {}),
    intents,
    types,
  }
}

function parseBuildState(value: unknown): SmapiBuildState {
  if (typeof value !== 'string') {
    return 'UNKNOWN'
  }
  switch (value.toUpperCase()) {
    case 'IN_PROGRESS':
    case 'SUCCEEDED':
    case 'FAILED':
      return value.toUpperCase() as SmapiBuildState
    default:
      return 'UNKNOWN'
  }
}

function parseErrors(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const errors: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      errors.push(entry.trim())
      continue
    }
    if (!isRecord(entry)) {
      continue
    }
    const message = stringField(entry, ['message', 'description', 'detail'])
    const code = stringField(entry, ['code'])
    if (message !== undefined) {
      errors.push(code !== undefined ? `${code}: ${message}` : message)
    } else if (code !== undefined) {
      errors.push(code)
    }
  }
  return errors
}

function snapshotFrom(
  value: unknown,
  fallback: unknown,
): SmapiBuildStateSnapshot {
  const envelope = record(value)
  const request = record(envelope['lastUpdateRequest'])
  return {
    status: parseBuildState(
      request['status'] ?? envelope['status'] ?? fallback,
    ),
    errors: parseErrors(request['errors'] ?? envelope['errors']),
  }
}

function parseVendors(payload: unknown): VendorSummary[] {
  const root = record(payload)
  const candidates = Array.isArray(payload)
    ? payload
    : Array.isArray(root['vendors'])
      ? (root['vendors'] as unknown[])
      : []
  const vendors: VendorSummary[] = []
  for (const candidate of candidates) {
    const item = record(candidate)
    const id = stringField(item, ['id', 'vendorId'])
    if (id === undefined) {
      continue
    }
    const name = stringField(item, ['name', 'vendorName']) ?? id
    const roles: string[] = []
    if (Array.isArray(item['roles'])) {
      for (const role of item['roles']) {
        if (typeof role === 'string' && role.trim() !== '') {
          roles.push(role.trim())
        } else if (isRecord(role)) {
          const value = stringField(role, ['roleName', 'name', 'role'])
          if (value !== undefined) {
            roles.push(value)
          }
        }
      }
    }
    vendors.push({ id, name, roles })
  }
  return vendors
}

function parseNameByLocale(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {}
  }
  const names: Record<string, string> = {}
  for (const [locale, name] of Object.entries(value)) {
    if (typeof name === 'string' && name.trim() !== '') {
      names[locale] = name.trim()
    }
  }
  return names
}

function parseApis(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const apis: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      apis.push(entry.trim())
    }
  }
  return apis
}

function parseSkillSummaries(payload: unknown): RemoteSkillSummary[] {
  const root = record(payload)
  const candidates = Array.isArray(root['skills']) ? root['skills'] : []
  const skills: RemoteSkillSummary[] = []
  for (const candidate of candidates) {
    const item = record(candidate)
    const skillId = stringField(item, ['skillId', 'id'])
    if (skillId === undefined) {
      continue
    }
    const stage = stringField(item, ['stage']) ?? 'unknown'
    if (stage.toLowerCase() !== 'development') {
      continue
    }
    const apis = parseApis(item['apis'])
    if (
      apis !== undefined &&
      apis.length > 0 &&
      !apis.some((api) => api.toLowerCase() === 'custom')
    ) {
      continue
    }
    const lastUpdated = stringField(item, ['lastUpdated'])
    skills.push({
      skillId,
      nameByLocale: parseNameByLocale(item['nameByLocale']),
      stage,
      ...(lastUpdated !== undefined ? { lastUpdated } : {}),
      ...(apis !== undefined ? { apis } : {}),
    })
  }
  return skills
}

function sortSkillSummaries(
  skills: readonly RemoteSkillSummary[],
): RemoteSkillSummary[] {
  return skills
    .map((summary, index) => ({ summary, index }))
    .sort((left, right) => {
      const leftUpdated = left.summary.lastUpdated
      const rightUpdated = right.summary.lastUpdated
      if (leftUpdated !== undefined && rightUpdated !== undefined) {
        const leftTime = Date.parse(leftUpdated)
        const rightTime = Date.parse(rightUpdated)
        if (
          Number.isFinite(leftTime) &&
          Number.isFinite(rightTime) &&
          leftTime !== rightTime
        ) {
          return rightTime - leftTime
        }
        if (leftUpdated !== rightUpdated) {
          return rightUpdated.localeCompare(leftUpdated)
        }
        return left.index - right.index
      }
      if (leftUpdated !== undefined) {
        return -1
      }
      if (rightUpdated !== undefined) {
        return 1
      }
      return left.index - right.index
    })
    .map((entry) => entry.summary)
}

function extractSkillId(payload: unknown): string {
  const root = record(payload)
  const direct = stringField(root, ['skillId'])
  if (direct !== undefined) {
    return direct
  }
  const skill = record(root['skill'])
  const nested = stringField(skill, ['skillId', 'id'])
  if (nested !== undefined) {
    return nested
  }
  const links = record(root['_links'])
  for (const entry of Object.values(links)) {
    const href = stringField(record(entry), ['href'])
    if (href === undefined) {
      continue
    }
    const match = /\/skills\/([^/?#]+)/.exec(href)
    if (match?.[1] !== undefined && match[1] !== '') {
      return decodeURIComponent(match[1])
    }
  }
  throw new SkillPublisherError(
    'COMMAND_FAILED',
    'create-skill-for-vendor did not return a skillId',
  )
}

function looksLikeAuthFailure(value: string): boolean {
  return /\b(401|403)\b|unauthori[sz]ed|forbidden|not authenticated|unauthenticated|authentication|credentials|token.{0,40}(expired|invalid)|profile.{0,40}(not found|not configured|not exists|does not exist|missing)|cannot resolve profile|cli_config.{0,40}(not exists|does not exist|enoent|not found)|enoent.{0,120}cli_config|CliFileNotFoundError|lwa|login|sign[ -]?in|reauthenticate|ask configure/i.test(
    value,
  )
}

function looksLikeNotFound(value: string): boolean {
  return /\b404\b|not found|does not exist|no such (resource|model|skill|enablement)|enablement.{0,40}(not found|not enabled)/i.test(
    value,
  )
}

function parseLocalJsonPayload(contents: string, label: string): unknown {
  try {
    return JSON.parse(contents) as unknown
  } catch {
    throw new SkillPublisherError(
      'COMMAND_FAILED',
      `The local ${label} is not valid JSON`,
    )
  }
}

function looksLikeUnknownCommand(value: string): boolean {
  return /(unknown|unrecognized|invalid|unsupported).{0,30}(command|subcommand|operation)|command.{0,30}(not found|not recognized)|no such command|not a valid (command|subcommand|operation)/i.test(
    value,
  )
}

function looksLikeTosFailure(value: string): boolean {
  return /developer services agreement|terms of service|\btos\b|accept.{0,40}agreement|vendor.{0,60}(not (found|registered)|register|missing|empty)|no vendor/i.test(
    value,
  )
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed === '' || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function collectJsonErrorMessages(root: JsonRecord): string[] {
  const messages: string[] = []
  const pushValue = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '') {
      messages.push(value.trim())
    }
  }
  const pushObject = (value: unknown): void => {
    if (!isRecord(value)) {
      return
    }
    pushValue(value['message'])
    const violations = value['violations']
    if (Array.isArray(violations)) {
      for (const entry of violations) {
        if (typeof entry === 'string') {
          pushValue(entry)
        } else if (isRecord(entry)) {
          pushValue(entry['message'])
        }
      }
    }
  }

  pushObject(root)
  const response = root['response']
  pushObject(response)
  const detail = root['detail']
  if (typeof detail === 'string') {
    pushValue(detail)
  } else {
    pushObject(detail)
    if (isRecord(detail)) {
      const detailResponse = detail['response']
      if (typeof detailResponse === 'string') {
        pushValue(detailResponse)
      } else {
        pushObject(detailResponse)
      }
    }
  }
  const error = root['error']
  if (typeof error === 'string') {
    pushValue(error)
  } else {
    pushObject(error)
  }
  return uniqueNonEmpty(messages)
}

function capSummary(value: string): string {
  if (value.length <= MAX_ERROR_SUMMARY_CHARS) {
    return value
  }
  return `${value.slice(0, MAX_ERROR_SUMMARY_CHARS - 3).trimEnd()}...`
}

function summarizeAskError(raw: string): string {
  const cleaned = stripAnsi(raw).trim()
  if (cleaned === '') {
    return ''
  }
  let payload = parseJsonOutput(cleaned)
  if (!isRecord(payload)) {
    const objectStart = cleaned.indexOf('{')
    if (objectStart > 0) {
      payload = parseJsonOutput(cleaned.slice(objectStart))
    }
  }
  if (isRecord(payload)) {
    const messages = collectJsonErrorMessages(payload)
    if (messages.length > 0) {
      return capSummary(scrubSecrets(messages.join('; ')))
    }
  }
  const withoutStacks = cleaned
    .split(/\r?\n/)
    .filter((line) => !/^\s+at\s+/.test(line))
    .join(' ')
  return capSummary(scrubSecrets(withoutStacks))
}

/**
 * ask-cli subprocess provider. Every SMAPI command uses an explicit argument
 * array with `shell: false`; Amazon credentials remain inside ask-cli.
 */
export class AskCliSkillPublisher implements AlexaSkillPublisher {
  readonly kind = 'ask-cli'
  private readonly binary: string
  private readonly profile: string
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv

  constructor(options: AskCliSkillPublisherOptions = {}) {
    this.binary = options.binary ?? 'ask'
    this.profile = options.profile ?? 'default'
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.env = options.env ?? process.env
  }

  async healthcheck(): Promise<{
    ok: boolean
    version?: string
    detail?: string
  }> {
    try {
      const result = await this.run(['--version'])
      if (result.exitCode !== 0) {
        return {
          ok: false,
          detail:
            scrubSecrets(`${result.stderr}\n${result.stdout}`) ||
            `ask --version exited with code ${String(result.exitCode)}`,
        }
      }
      const output = stripAnsi(result.stdout).trim()
      const version = /(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(output)?.[1]
      return {
        ok: true,
        ...(version !== undefined ? { version } : {}),
        detail: output === '' ? 'ask-cli is installed' : output,
      }
    } catch (error) {
      return { ok: false, detail: (error as Error).message }
    }
  }

  async listVendors(): Promise<VendorSummary[]> {
    const payload = await this.runSmapiJson(['get-vendor-list'])
    const vendors = parseVendors(payload)
    if (vendors.length === 0) {
      throw new SkillPublisherError('AMAZON_TOS_REQUIRED', AMAZON_TOS_MESSAGE)
    }
    return vendors
  }

  async listSkills(_vendorId?: string): Promise<RemoteSkillSummary[]> {
    const skills: RemoteSkillSummary[] = []
    const seenTokens = new Set<string>()
    let nextToken: string | undefined
    for (let page = 0; page < MAX_LIST_SKILLS_PAGES; page += 1) {
      const args = ['list-skills-for-vendor']
      if (nextToken !== undefined) {
        args.push('--next-token', nextToken)
      }
      const payload = await this.runSmapiJson(args)
      const root = record(payload)
      skills.push(...parseSkillSummaries(payload))
      const rawNextToken = root['nextToken']
      const candidateToken =
        typeof rawNextToken === 'string' && rawNextToken.trim() !== ''
          ? rawNextToken.trim()
          : undefined
      if (candidateToken === undefined || seenTokens.has(candidateToken)) {
        break
      }
      seenTokens.add(candidateToken)
      nextToken = candidateToken
    }
    return sortSkillSummaries(skills)
  }

  async createSkill(
    vendorId: string,
    manifestJson: string,
  ): Promise<{ skillId: string }> {
    const parsed = parseLocalJsonPayload(manifestJson, 'skill manifest')
    const manifest =
      isRecord(parsed) && isRecord(parsed['manifest'])
        ? parsed['manifest']
        : parsed
    const contents = JSON.stringify({ vendorId, manifest })
    const payload = await this.withTempJsonFile(contents, (path) =>
      this.runSmapiJson([
        'create-skill-for-vendor',
        '--manifest',
        `file:${path}`,
      ]),
    )
    return { skillId: extractSkillId(payload) }
  }

  async updateManifest(skillId: string, manifestJson: string): Promise<void> {
    const parsed = parseLocalJsonPayload(manifestJson, 'skill manifest')
    const contents = JSON.stringify(
      isRecord(parsed) && isRecord(parsed['manifest'])
        ? parsed
        : { manifest: parsed },
    )
    await this.withTempJsonFile(contents, (path) =>
      this.runSmapi([
        'update-skill-manifest',
        '--skill-id',
        skillId,
        '--stage',
        'development',
        '--manifest',
        `file:${path}`,
      ]),
    )
  }

  async updateInteractionModel(
    skillId: string,
    locale: SupportedLocale,
    modelJson: string,
  ): Promise<void> {
    await this.withTempJsonFile(modelJson, (path) =>
      this.runSmapi([
        'set-interaction-model',
        '--skill-id',
        skillId,
        '--stage',
        'development',
        '--locale',
        locale,
        '--interaction-model',
        `file:${path}`,
      ]),
    )
  }

  async getSkillStatus(skillId: string): Promise<SkillStatusSnapshot> {
    const payload = await this.runSmapiJson([
      'get-skill-status',
      '--skill-id',
      skillId,
    ])
    const root = record(payload)
    const interactionModels: Record<string, SmapiBuildStateSnapshot> = {}
    for (const [locale, value] of Object.entries(
      record(root['interactionModel']),
    )) {
      interactionModels[locale] = snapshotFrom(value, undefined)
    }
    return {
      manifest: snapshotFrom(root['manifest'], undefined),
      interactionModels,
    }
  }

  async enableForTesting(skillId: string): Promise<void> {
    await this.runSmapi([
      'set-skill-enablement',
      '--skill-id',
      skillId,
      '--stage',
      'development',
    ])
  }

  async getEnablementStatus(skillId: string): Promise<boolean> {
    const baseArgs = ['--skill-id', skillId, '--stage', 'development']
    const commands = [
      'get-skill-enablement-status',
      'get-skill-enablement',
    ] as const
    let lastError: SkillPublisherError | undefined
    for (const [index, command] of commands.entries()) {
      const result = await this.runSmapiCommand([command, ...baseArgs])
      const output = `${result.stderr}\n${result.stdout}`
      if (result.exitCode === 0) {
        const trimmed = stripAnsi(result.stdout).trim()
        if (trimmed === '') {
          return true
        }
        const payload = parseJsonOutput(result.stdout)
        if (payload === undefined) {
          return true
        }
        const root = record(payload)
        const direct = root['enabled']
        if (typeof direct === 'boolean') {
          return direct
        }
        const nested = record(root['enablement'])['enabled']
        if (typeof nested === 'boolean') {
          return nested
        }
        return true
      }
      const mapped = this.commandError([command], result)
      if (
        mapped.code === 'ASK_AUTH_REQUIRED' ||
        mapped.code === 'AMAZON_TOS_REQUIRED' ||
        mapped.code === 'ASK_NOT_INSTALLED'
      ) {
        throw mapped
      }
      if (index === 0 && looksLikeUnknownCommand(output)) {
        lastError = mapped
        continue
      }
      if (looksLikeUnknownCommand(output)) {
        throw mapped
      }
      if (looksLikeNotFound(output)) {
        return false
      }
      throw mapped
    }
    throw (
      lastError ??
      new SkillPublisherError(
        'COMMAND_FAILED',
        'Could not read the skill enablement status',
      )
    )
  }

  async getManifestSummary(
    skillId: string,
  ): Promise<RemoteSkillManifestSummary> {
    const payload = await this.runSmapiJson([
      'get-skill-manifest',
      '--skill-id',
      skillId,
      '--stage',
      'development',
    ])
    const root = record(payload)
    const manifest = isRecord(root['manifest']) ? root['manifest'] : root
    const endpoint = recordAt(manifest, ['apis', 'custom', 'endpoint'])
    const endpointUrl =
      endpoint !== null
        ? stringField(endpoint, ['uri', 'endpointUrl'])
        : undefined
    const sslCertificateType =
      endpoint !== null
        ? stringField(endpoint, ['sslCertificateType', 'sslCertificate'])
        : undefined
    const locales = recordAt(manifest, ['publishingInformation', 'locales'])
    return {
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(sslCertificateType !== undefined ? { sslCertificateType } : {}),
      locales: locales !== null ? Object.keys(locales) : [],
    }
  }

  async getInteractionModel(
    skillId: string,
    locale: SupportedLocale,
  ): Promise<RemoteLanguageModel | undefined> {
    const result = await this.runSmapiCommand([
      'get-interaction-model',
      '--skill-id',
      skillId,
      '--stage',
      'development',
      '--locale',
      locale,
    ])
    if (result.exitCode !== 0) {
      const output = `${result.stderr}\n${result.stdout}`
      const mapped = this.commandError(['get-interaction-model'], result)
      if (
        mapped.code === 'ASK_AUTH_REQUIRED' ||
        mapped.code === 'AMAZON_TOS_REQUIRED' ||
        mapped.code === 'ASK_NOT_INSTALLED'
      ) {
        throw mapped
      }
      if (looksLikeNotFound(output)) {
        return undefined
      }
      throw mapped
    }
    const trimmed = stripAnsi(result.stdout).trim()
    if (trimmed === '') {
      return undefined
    }
    const payload = parseJsonOutput(result.stdout)
    if (payload === undefined) {
      throw new SkillPublisherError(
        'COMMAND_FAILED',
        'ask smapi get-interaction-model did not return valid JSON',
      )
    }
    const root = record(payload)
    const languageModel = recordAt(root, ['interactionModel', 'languageModel'])
    if (languageModel === null) {
      return undefined
    }
    return parseRemoteLanguageModel(languageModel)
  }

  async getInteractionModelInvocationName(
    skillId: string,
    locale: SupportedLocale,
  ): Promise<string | undefined> {
    return (await this.getInteractionModel(skillId, locale))?.invocationName
  }

  private async withTempJsonFile<T>(
    contents: string,
    operation: (path: string) => Promise<T>,
  ): Promise<T> {
    const directory = mkdtempSync(join(tmpdir(), 'aata-smapi-'))
    const path = join(directory, 'payload.json')
    try {
      chmodSync(directory, 0o700)
      writeFileSync(path, contents, { mode: 0o600 })
      chmodSync(path, 0o600)
      return await operation(path)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  private runSmapiCommand(args: string[]): Promise<RunResult> {
    return this.run(['smapi', ...args, '--profile', this.profile])
  }

  private async runSmapiJson(args: string[]): Promise<unknown> {
    const result = await this.runSmapiCommand(args)
    if (result.exitCode !== 0) {
      throw this.commandError(args, result)
    }
    const payload = parseJsonOutput(result.stdout)
    if (payload === undefined) {
      throw new SkillPublisherError(
        'COMMAND_FAILED',
        `ask smapi ${args[0] ?? 'command'} did not return valid JSON`,
      )
    }
    return payload
  }

  private async runSmapi(args: string[]): Promise<void> {
    const result = await this.runSmapiCommand(args)
    if (result.exitCode !== 0) {
      throw this.commandError(args, result)
    }
  }

  private commandError(args: string[], result: RunResult): SkillPublisherError {
    const rawOutput = `${result.stderr}\n${result.stdout}`
    const output = scrubSecrets(rawOutput)
    const command = args[0] ?? 'command'
    if (looksLikeTosFailure(output)) {
      return new SkillPublisherError('AMAZON_TOS_REQUIRED', AMAZON_TOS_MESSAGE)
    }
    if (looksLikeAuthFailure(output)) {
      return new SkillPublisherError('ASK_AUTH_REQUIRED', ASK_AUTH_MESSAGE)
    }
    const summary = summarizeAskError(rawOutput)
    return new SkillPublisherError(
      'COMMAND_FAILED',
      summary === ''
        ? `ask smapi ${command} exited with code ${String(result.exitCode)}`
        : `ask smapi ${command} failed: ${summary}`,
    )
  }

  private run(args: string[]): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
      let child
      try {
        child = spawn(this.binary, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: this.env,
        })
      } catch (error) {
        reject(this.normalizeSpawnError(error))
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false

      const finish = (result: RunResult): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const fail = (error: Error): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        reject(error)
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, this.timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = appendCapped(stdout, chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = appendCapped(stderr, chunk)
      })
      child.on('error', (error) => {
        fail(this.normalizeSpawnError(error))
      })
      child.on('close', (code, signal) => {
        if (timedOut) {
          fail(
            new SkillPublisherError(
              'COMMAND_FAILED',
              `ask command timed out after ${String(this.timeoutMs)} ms`,
            ),
          )
          return
        }
        if (signal !== null) {
          fail(
            new SkillPublisherError(
              'COMMAND_FAILED',
              `ask command was terminated by ${signal}`,
            ),
          )
          return
        }
        finish({ stdout, stderr, exitCode: code ?? 0 })
      })
    })
  }

  private normalizeSpawnError(error: unknown): Error {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return new SkillPublisherError(
        'ASK_NOT_INSTALLED',
        'ask-cli is not installed or the configured ask binary was not found. Install it with "npm install -g ask-cli", then run "aata skill auth".',
      )
    }
    return error instanceof Error
      ? error
      : new SkillPublisherError('COMMAND_FAILED', String(error))
  }
}
