import type { ProgressTargetKind } from '../contracts/index.js'
import { message } from './messages.js'

export type ToolCategory =
  'terminal' | 'read' | 'edit' | 'search' | 'web' | 'think' | 'other'

export type ProgressDetailMode = 'off' | 'general' | 'smart'

export interface ToolProgressInput {
  locale: string
  agentDisplayName: string
  toolName?: string | null | undefined
  progressSummary?: string | null | undefined
  progressDetail?: ProgressDetailMode
  target?: string | null | undefined
  targetKind?: ProgressTargetKind | null | undefined
  toolCallCount: number
}

interface CategoryRule {
  category: Exclude<ToolCategory, 'other'>
  pattern: RegExp
  key:
    | 'progressTerminal'
    | 'progressRead'
    | 'progressEdit'
    | 'progressSearch'
    | 'progressWeb'
    | 'progressThink'
}

/**
 * Ordered classification rules. The first matching category wins, mirroring
 * the Phase 2 specification's precedence.
 */
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: 'terminal',
    key: 'progressTerminal',
    pattern:
      /(?:^|[^a-z0-9])(?:bash|sh|zsh|cmd|exec\w*|terminal|command\w*|shell|run\w*)(?:[^a-z0-9]|$)/i,
  },
  {
    category: 'read',
    key: 'progressRead',
    pattern:
      /(?:^|[^a-z0-9])(?:read\w*|cat|view\w*|open\w*|file_read)(?:[^a-z0-9]|$)/i,
  },
  {
    category: 'edit',
    key: 'progressEdit',
    pattern:
      /(?:^|[^a-z0-9])(?:writ\w*|edit\w*|patch\w*|replace\w*|creat\w*|delet\w*|apply_diff)(?:[^a-z0-9]|$)/i,
  },
  {
    category: 'search',
    key: 'progressSearch',
    pattern:
      /(?:^|[^a-z0-9])(?:grep\w*|glob\w*|search\w*|find\w*|ls|list\w*|ripgrep)(?:[^a-z0-9]|$)/i,
  },
  {
    category: 'web',
    key: 'progressWeb',
    pattern:
      /(?:^|[^a-z0-9])(?:fetch\w*|webfetch|websearch|http|curl|browser)(?:[^a-z0-9]|$)/i,
  },
  {
    category: 'think',
    key: 'progressThink',
    pattern:
      /(?:^|[^a-z0-9])(?:think\w*|plan\w*|reason\w*|todo)(?:[^a-z0-9]|$)/i,
  },
]

const TRAVERSAL_PATH_PATTERN = /(^|[\s([{"'=:])((?:\.\.[/\\])+[^\s]+)/g
const ABSOLUTE_PATH_PATTERN =
  /(^|[\s([{"'=:])((?:\/[^\s/]+){3,}\/?|[A-Za-z]:[/\\][^\s]+|\\\\[^\s]+)/g
const TRAILING_PUNCTUATION_PATTERN = /[.,:;)\]}'"]+$/

function isWindowsStylePath(value: string): boolean {
  return value.includes('\\') || /^[A-Za-z]:/.test(value)
}

function windowsDriveLetter(value: string): string | undefined {
  const match = /^([A-Za-z]):[/\\]/.exec(value)
  return match?.[1]?.toLowerCase()
}

function normalizePathSegments(value: string): string[] {
  const normalized = value.replaceAll('\\', '/').replace(/^[A-Za-z]:\//, '')
  const raw = normalized
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
  let index = 0
  while (index < raw.length && raw[index] === '..') {
    index += 1
  }
  const segments: string[] = []
  for (const segment of raw.slice(index)) {
    if (segment === '..') {
      segments.pop()
    } else {
      segments.push(segment)
    }
  }
  return segments
}

function matchesWorkspacePrefix(
  segments: readonly string[],
  workspaceSegments: readonly string[],
  caseInsensitive: boolean,
): boolean {
  if (
    workspaceSegments.length === 0 ||
    segments.length <= workspaceSegments.length
  ) {
    return false
  }
  return workspaceSegments.every((segment, index) => {
    const candidate = segments[index]
    if (candidate === undefined) {
      return false
    }
    return caseInsensitive
      ? candidate.toLowerCase() === segment.toLowerCase()
      : candidate === segment
  })
}

function sanitizePathToken(token: string, workspaceCwd?: string): string {
  const punctuation = TRAILING_PUNCTUATION_PATTERN.exec(token)
  const suffix = punctuation?.[0] ?? ''
  const pathPart = suffix === '' ? token : token.slice(0, -suffix.length)
  if (pathPart === '') {
    return token
  }
  const normalized = pathPart.replaceAll('\\', '/')
  const isAbsolute =
    normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
  const segments = normalizePathSegments(pathPart)
  const pathDrive = windowsDriveLetter(pathPart)
  if (
    segments.length === 0 ||
    (isAbsolute && segments.length < 3 && pathDrive === undefined)
  ) {
    return token
  }
  if (workspaceCwd !== undefined) {
    const workspaceSegments = normalizePathSegments(workspaceCwd)
    const caseInsensitive =
      isWindowsStylePath(pathPart) || isWindowsStylePath(workspaceCwd)
    const workspaceDrive = windowsDriveLetter(workspaceCwd)
    const drivesCompatible =
      pathDrive === undefined ||
      (workspaceDrive !== undefined && pathDrive === workspaceDrive)
    if (
      drivesCompatible &&
      matchesWorkspacePrefix(segments, workspaceSegments, caseInsensitive)
    ) {
      const separator =
        pathPart.includes('\\') && !pathPart.includes('/') ? '\\' : '/'
      return `${segments.slice(workspaceSegments.length).join(separator)}${suffix}`
    }
  }
  if (isAbsolute) {
    return token
  }
  const basename = segments[segments.length - 1]
  return basename === undefined ? token : `${basename}${suffix}`
}

export function sanitizeProgressSummary(
  summary: string,
  workspaceCwd?: string,
): string {
  if (summary === '') {
    return summary
  }
  const replaceToken = (
    _match: string,
    prefix: string,
    token: string,
  ): string => `${prefix}${sanitizePathToken(token, workspaceCwd)}`
  return summary
    .replace(TRAVERSAL_PATH_PATTERN, replaceToken)
    .replace(ABSOLUTE_PATH_PATTERN, replaceToken)
}

export function classifyToolCategory(
  toolName?: string | null,
  progressSummary?: string | null,
): ToolCategory {
  const combined = `${toolName ?? ''} ${progressSummary ?? ''}`.trim()
  if (combined === '') {
    return 'other'
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category
    }
  }
  return 'other'
}

function cleanToolLabel(
  toolName?: string | null,
  progressSummary?: string | null,
): string {
  const source = (toolName ?? progressSummary ?? '').trim()
  if (source === '') {
    return 'tool'
  }
  if (
    /[\\/]|https?:\/\/|=/.test(source) ||
    /(?:secret|token|credential|password|private[_-]?key)/i.test(source)
  ) {
    return 'tool'
  }
  const cleaned = source
    .replace(/[^\p{L}\p{N}\s._-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim()
  return cleaned === '' ? 'tool' : cleaned
}

/**
 * Builds deterministic, localized natural-speech progress narration for a
 * running job. It never speaks raw English driver strings: recognized tools
 * map to localized phrases and unknown tools become a short generic label.
 */
const SENSITIVE_FILENAME_PATTERN =
  /(?:secret|token|credential|password|private[_-]?key)/i

const SAFE_RUNNER_BINARIES = new Set([
  'pnpm',
  'npm',
  'yarn',
  'git',
  'gh',
  'cargo',
  'go',
  'docker',
  'kubectl',
])

const ALPHANUMERIC_SUBCOMMAND = /^[a-z0-9]+$/i
const SAFE_EXECUTABLE = /^[a-z0-9._+-]+$/i

function stripQuotesAndTrailingPunctuation(value: string): string {
  let current = value.trim()
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const next = current
      .replace(/^[\s"'`]+/, '')
      .replace(/[\s"'`.,;:!?)\]}>]+$/g, '')
      .trim()
    if (next === current) {
      break
    }
    current = next
  }
  return current
}

function isSensitiveFilename(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower === '.npmrc' ||
    lower === '.netrc' ||
    lower.startsWith('id_rsa') ||
    lower.startsWith('id_ed25519') ||
    lower.startsWith('id_ecdsa') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p12') ||
    SENSITIVE_FILENAME_PATTERN.test(name)
  )
}

function sanitizeFileTarget(rawValue: string): string | undefined {
  const withoutQuery = rawValue.split(/[?#]/, 1)[0] ?? ''
  const segments = stripQuotesAndTrailingPunctuation(withoutQuery)
    .split(/[\\/]+/)
    .filter((segment) => segment !== '')
  const last = segments[segments.length - 1]
  if (last === undefined) {
    return undefined
  }
  const base = stripQuotesAndTrailingPunctuation(last)
    .replace(/\s+/g, ' ')
    .trim()
  if (base === '' || base === '.' || base === '..') {
    return undefined
  }
  if (isSensitiveFilename(base)) {
    return undefined
  }
  return base.slice(0, 40)
}

function basenameOfPath(value: string): string | undefined {
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '')
  const last = segments[segments.length - 1]
  if (last === undefined || last === '.' || last === '..') {
    return undefined
  }
  return last
}

function unwrapMatchingQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function stripShellPrefixes(input: string): string {
  let command = input.trim()
  for (let iteration = 0; iteration < 8; iteration += 1) {
    const before = command
    const shellWrapper = /^(?:bash|sh|zsh|dash|ksh)\s+-c\s+([\s\S]+)$/i.exec(
      command,
    )
    if (shellWrapper !== null) {
      command = unwrapMatchingQuotes(shellWrapper[1] ?? '')
      continue
    }
    const cmdWrapper = /^cmd(?:\.exe)?\s+\/c\s+([\s\S]+)$/i.exec(command)
    if (cmdWrapper !== null) {
      command = unwrapMatchingQuotes(cmdWrapper[1] ?? '')
      continue
    }
    command = command.replace(
      /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/,
      '',
    )
    command = command.replace(/^cd\s+[^&;]+(?:&&|;)\s*/i, '')
    command = command.replace(/^(?:npx|pnpm\s+dlx)\s+/i, '')
    if (command === before) {
      break
    }
  }
  return command.trim()
}

function sanitizeCommandTarget(rawValue: string): string | undefined {
  const command = stripShellPrefixes(rawValue)
  if (command === '') {
    return undefined
  }
  const tokenMatch = /^(['"]?)([^\s'"]+)\1/.exec(command)
  const token = tokenMatch?.[2]
  if (token === undefined || token.startsWith('-')) {
    return undefined
  }
  const baseName = basenameOfPath(token)
  if (baseName === undefined) {
    return undefined
  }
  const base = baseName.toLowerCase()
  if (base === '' || !SAFE_EXECUTABLE.test(base)) {
    return undefined
  }
  if (!SAFE_RUNNER_BINARIES.has(base)) {
    return base.slice(0, 32)
  }
  const rest = command.slice(tokenMatch?.[0]?.length ?? 0).trim()
  const nextToken = /^([^\s'"]+)/.exec(rest)?.[1]
  if (
    nextToken !== undefined &&
    ALPHANUMERIC_SUBCOMMAND.test(nextToken) &&
    !nextToken.startsWith('-')
  ) {
    return `${base} ${nextToken.toLowerCase()}`.slice(0, 32)
  }
  return base
}

function sanitizeHostTarget(rawValue: string): string | undefined {
  const trimmed = rawValue.trim().replace(/^["'`]+|["'`]+$/g, '')
  if (trimmed === '') {
    return undefined
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined
  }
  if (url.username !== '' || url.password !== '') {
    return undefined
  }
  let hostname = url.hostname.toLowerCase().replace(/^www\./, '')
  if (hostname === '') {
    return undefined
  }
  if (
    hostname.includes(':') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname.startsWith('[')
  ) {
    return undefined
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname)) {
    return undefined
  }
  hostname = hostname.replace(/\.+$/, '')
  if (hostname === '') {
    return undefined
  }
  return hostname.slice(0, 40)
}

/**
 * Extracts a short, speech-safe progress target. Every branch is fail-closed:
 * anything that could contain flags, arguments, credentials, queries, paths,
 * or sensitive filenames returns `undefined` so callers speak a general
 * category phrase instead.
 */
export function sanitizeProgressTarget(
  kind: ProgressTargetKind,
  rawValue: unknown,
): string | undefined {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    return undefined
  }
  if (kind === 'file') {
    return sanitizeFileTarget(rawValue)
  }
  if (kind === 'command') {
    return sanitizeCommandTarget(rawValue)
  }
  return sanitizeHostTarget(rawValue)
}

function smartTargetKey(
  category: ToolCategory,
  targetKind: ProgressTargetKind,
):
  | 'progressEditFile'
  | 'progressReadFile'
  | 'progressTerminalCommand'
  | 'progressWebHost'
  | undefined {
  if (targetKind === 'file') {
    if (category === 'edit') {
      return 'progressEditFile'
    }
    if (category === 'read') {
      return 'progressReadFile'
    }
  }
  if (targetKind === 'command' && category === 'terminal') {
    return 'progressTerminalCommand'
  }
  if (targetKind === 'host' && category === 'web') {
    return 'progressWebHost'
  }
  return undefined
}

export function formatToolProgressSpeech(options: ToolProgressInput): string {
  const { locale, agentDisplayName } = options
  const detail = options.progressDetail ?? 'smart'
  if (detail === 'off') {
    return message(locale, 'working')
  }
  const category = classifyToolCategory(
    options.toolName,
    options.progressSummary,
  )
  const rule = CATEGORY_RULES.find(
    (candidate) => candidate.category === category,
  )

  let speech: string | undefined
  if (
    detail === 'smart' &&
    options.targetKind !== null &&
    options.targetKind !== undefined
  ) {
    const safeTarget = sanitizeProgressTarget(
      options.targetKind,
      options.target,
    )
    const key =
      safeTarget === undefined
        ? undefined
        : smartTargetKey(category, options.targetKind)
    if (key !== undefined && safeTarget !== undefined) {
      speech = message(locale, key, {
        agent: agentDisplayName,
        target: safeTarget,
      })
    }
  }
  if (speech === undefined) {
    if (rule !== undefined) {
      speech = message(locale, rule.key, { agent: agentDisplayName })
    } else {
      speech = message(locale, 'progressGeneric', {
        agent: agentDisplayName,
        tool: cleanToolLabel(options.toolName, options.progressSummary),
      })
    }
  }

  const count = Number.isFinite(options.toolCallCount)
    ? Math.max(0, Math.trunc(options.toolCallCount))
    : 0
  if (count > 1) {
    speech += message(locale, 'progressStepsSuffix', { count: String(count) })
  }
  return speech
}
