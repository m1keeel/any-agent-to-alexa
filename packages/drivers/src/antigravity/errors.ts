const MAX_NOTICE_LENGTH = 16_384

export type AntigravityErrorCode =
  | 'ANTIGRAVITY_AUTH_REQUIRED'
  | 'ANTIGRAVITY_QUOTA_EXCEEDED'
  | 'ANTIGRAVITY_VERIFICATION_REQUIRED'
  | 'ANTIGRAVITY_MODEL_INVALID'
  | 'ANTIGRAVITY_PROVIDER_ERROR'

export interface AntigravityErrorClassification {
  code: AntigravityErrorCode
  message: string
  recoverable: true
}

export interface AntigravityRpcErrorInput {
  rpcCode?: number
  message: string
  data?: unknown
}

const AUTH_REQUIRED_MESSAGE =
  "Antigravity is not authenticated. Run 'agy login' on the bridge host and retry."
const QUOTA_EXCEEDED_MESSAGE =
  "Antigravity reached a quota or usage limit. Retry later or check your plan quota with 'agy usage'."
const VERIFICATION_REQUIRED_MESSAGE =
  "Antigravity requires account verification before continuing. Open 'agy' on the bridge host to verify your account."
const MODEL_INVALID_MESSAGE =
  "Antigravity rejected the configured model. Run 'agy models' on the bridge host to list valid models."

const WARNING_PREFIX_PATTERN = /^\u26A0\uFE0F?(?:\s|$)/u
const WARNING_STRIP_PATTERN = /^\u26A0\uFE0F?\s*/u
const PARAGRAPH_BREAK_PATTERN = /\r?\n[ \t]*\r?\n/

const AUTH_PATTERNS = [/\bAuthentication required\b/i, /\bUNAUTHENTICATED\b/i]
const VERIFICATION_PATTERNS = [/\bVALIDATION_REQUIRED\b/i]
const QUOTA_PATTERNS = [
  /\bIndividual quota reached\b/i,
  /\b5-hour\b[^\n]{0,160}\blimit reached\b/i,
  /\bWeekly\b[^\n]{0,160}\blimit reached\b/i,
  /\bYou have exhausted your (?:quota|capacity)\b/i,
  /\bprepaid balance is insufficient\b/i,
  /\bRESOURCE_EXHAUSTED\b/i,
  /\bquotas?\b[^\n]{0,80}\b(?:exceeded|reached|exhausted)\b/i,
  /\busage limit\b[^\n]{0,80}\b(?:reached|exceeded)\b/i,
  /\bresource[- ]exhausted\b/i,
]
const MODEL_INVALID_PATTERNS = [
  /\bUnknown model ID\b/i,
  /\bMODEL_PLACEHOLDER_[A-Za-z0-9_-]*/i,
]
const PROVIDER_ERROR_PATTERNS = [
  /^agent executor error\s*:/i,
  /^failed to construct executor\s*:/i,
  /^[A-Z][A-Z0-9_]{2,}\s*\(code\s+-?\d+\)(?=$|[^\w])/,
  /^There was a network issue connecting to the server, please try again\b/i,
]

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

function standaloneWarningBody(text: string): string | null {
  const trimmed = text.trim()
  if (
    trimmed === '' ||
    trimmed.length > MAX_NOTICE_LENGTH ||
    PARAGRAPH_BREAK_PATTERN.test(trimmed) ||
    !WARNING_PREFIX_PATTERN.test(trimmed)
  ) {
    return null
  }
  return trimmed.replace(WARNING_STRIP_PATTERN, '').trim()
}

function conciseProviderMessage(body: string): string {
  const firstLine = body.split(/\r?\n/)[0] ?? ''
  let summary = firstLine
  const jsonStart = summary.search(/[{[]/)
  if (jsonStart >= 0) {
    summary = summary.slice(0, jsonStart)
  }
  summary = summary.replace(/\s+/g, ' ').trim()
  if (summary.length > 240) {
    summary = `${summary.slice(0, 237).trimEnd()}...`
  }
  return summary === ''
    ? 'Antigravity provider error.'
    : `Antigravity provider error: ${summary}`
}

function classifyBody(body: string): AntigravityErrorClassification | null {
  if (body === '') {
    return null
  }
  if (matchesAny(AUTH_PATTERNS, body)) {
    return {
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      message: AUTH_REQUIRED_MESSAGE,
      recoverable: true,
    }
  }
  if (matchesAny(VERIFICATION_PATTERNS, body)) {
    return {
      code: 'ANTIGRAVITY_VERIFICATION_REQUIRED',
      message: VERIFICATION_REQUIRED_MESSAGE,
      recoverable: true,
    }
  }
  if (matchesAny(QUOTA_PATTERNS, body)) {
    return {
      code: 'ANTIGRAVITY_QUOTA_EXCEEDED',
      message: QUOTA_EXCEEDED_MESSAGE,
      recoverable: true,
    }
  }
  if (matchesAny(MODEL_INVALID_PATTERNS, body)) {
    return {
      code: 'ANTIGRAVITY_MODEL_INVALID',
      message: MODEL_INVALID_MESSAGE,
      recoverable: true,
    }
  }
  if (matchesAny(PROVIDER_ERROR_PATTERNS, body)) {
    return {
      code: 'ANTIGRAVITY_PROVIDER_ERROR',
      message: conciseProviderMessage(body),
      recoverable: true,
    }
  }
  return null
}

export function classifyAntigravityNotice(
  text: string,
): AntigravityErrorClassification | null {
  const body = standaloneWarningBody(text)
  if (body === null) {
    return null
  }
  return classifyBody(body)
}

function dataText(data: unknown): string {
  if (data === undefined) {
    return ''
  }
  try {
    const serialized = typeof data === 'string' ? data : JSON.stringify(data)
    return serialized.slice(0, MAX_NOTICE_LENGTH)
  } catch {
    return ''
  }
}

export function classifyAntigravityRpcError(
  input: AntigravityRpcErrorInput,
): AntigravityErrorClassification | null {
  if (input.rpcCode === -32000) {
    return {
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      message: AUTH_REQUIRED_MESSAGE,
      recoverable: true,
    }
  }
  const message = input.message.slice(0, MAX_NOTICE_LENGTH)
  const notice = classifyAntigravityNotice(message)
  if (notice !== null) {
    return notice
  }
  const fromMessage = classifyBody(message)
  if (fromMessage !== null) {
    return fromMessage
  }
  const data = dataText(input.data)
  if (data !== '') {
    const fromData = classifyBody(data)
    if (fromData !== null) {
      return fromData
    }
  }
  return null
}
