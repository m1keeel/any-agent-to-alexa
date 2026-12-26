import { message } from './messages.js'

export type ToolCategory =
  'terminal' | 'read' | 'edit' | 'search' | 'web' | 'think' | 'other'

export interface ToolProgressInput {
  locale: string
  agentDisplayName: string
  toolName?: string | null | undefined
  progressSummary?: string | null | undefined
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
export function formatToolProgressSpeech(options: ToolProgressInput): string {
  const { locale, agentDisplayName } = options
  const category = classifyToolCategory(
    options.toolName,
    options.progressSummary,
  )
  const rule = CATEGORY_RULES.find(
    (candidate) => candidate.category === category,
  )

  let speech: string
  if (rule !== undefined) {
    speech = message(locale, rule.key, { agent: agentDisplayName })
  } else {
    speech = message(locale, 'progressGeneric', {
      agent: agentDisplayName,
      tool: cleanToolLabel(options.toolName, options.progressSummary),
    })
  }

  const count = Number.isFinite(options.toolCallCount)
    ? Math.max(0, Math.trunc(options.toolCallCount))
    : 0
  if (count > 1) {
    speech += message(locale, 'progressStepsSuffix', { count: String(count) })
  }
  return speech
}
