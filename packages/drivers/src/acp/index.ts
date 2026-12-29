import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { z } from 'zod'
import {
  DriverError,
  sanitizeProgressSummary,
  sanitizeProgressTarget,
  type AgentCapabilities,
  type AgentDriver,
  type HealthcheckResult,
  type NormalizedEvent,
  type ProgressTargetKind,
  type RunHandle,
  type RunInput,
} from '@any-agent-alexa/core'
import {
  buildSpawnEnv,
  ensureWorkspaceDirectory,
  isExecutableAvailable,
  rejectLegacyPauseOnWriteKey,
  tail,
  terminateChild,
} from '../shared/index.js'
import {
  classifyAntigravityNotice,
  classifyAntigravityRpcError,
} from '../antigravity/errors.js'
import {
  AcpProcessPool,
  buildAcpPoolKey,
  type PoolableAcpConnection,
} from './pool.js'
import {
  isSafeReadOnlyShellCommand,
  isSafeReadOnlyWorkingDirectory,
} from './readonly-commands.js'
import { PACKAGE_VERSION } from '../version.js'

export const AcpMcpServerSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z
    .array(
      z.object({
        name: z.string().min(1),
        value: z.string(),
      }),
    )
    .optional(),
})

export const AcpConfigSchema = rejectLegacyPauseOnWriteKey(
  z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    mcpServers: z.array(AcpMcpServerSchema).default([]),
    initTimeoutMs: z.number().int().positive().default(10000),
    healthcheckArgs: z.array(z.string()).optional(),
    sessionMode: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    /** Internal dialect flag set by AntigravityDriver so its errors stay scoped. */
    antigravityDialect: z.boolean().optional(),
    /**
     * Internal flag set by OpenCodeDriver for read-only OpenCode 2.x runs where
     * OPENCODE_CONFIG_CONTENT gates shell with `ask` and edit with `deny`.
     */
    deferReadOnlyExecuteStub: z.boolean().default(false),
    /**
     * When true, write/execute permission requests received while running in
     * `confirm-write` are held for a mid-run verbal PIN instead of being
     * auto-allowed after the pre-flight PIN.
     */
    requireMidRunPin: z.boolean().default(false),
    keepAliveMs: z.number().int().min(0).max(600000).default(120000),
  }),
)

export type AcpConfig = z.infer<typeof AcpConfigSchema>

type JsonRpcRecord = Record<string, unknown>

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
}

class AcpRequestError extends DriverError {
  readonly rpcCode: number
  readonly data: unknown

  constructor(rpcCode: number, message: string, data: unknown) {
    super('ACP_RPC_ERROR', message)
    this.name = 'AcpRequestError'
    this.rpcCode = rpcCode
    this.data = data
  }
}

const OPENCODE_PROVIDER_LIMIT_NAMES = [
  'provider.rate-limit',
  'provider.quota',
  'provider.free-limit',
  'provider.budget-limit',
  'provider.model-budget-limit',
  'provider.chatgpt-limit',
  'provider.go-limit',
] as const

const FREE_MODEL_TRAINING_PATTERN =
  /free models? (?:may|can) train on request data|free endpoints? that train|allow free endpoints that train/i

/** Hermes emits `<tool>: <preview>` titles (e.g. "terminal: pytest -q"). */
const ACP_TOOL_TITLE_PATTERN = /^([a-z][a-z0-9_]*)(?::\s+([\s\S]+)|$)/
const HERMES_NO_PROVIDER_PATTERN =
  /^(?:\u26A0\uFE0F )?Hermes is not connected to any AI provider yet\./
const HERMES_NO_PROVIDER_MESSAGE =
  "Hermes is not connected to any AI provider yet. Run 'hermes model' to configure a provider."

function isHermesNoProvider(text: string): boolean {
  return HERMES_NO_PROVIDER_PATTERN.test(text.trim())
}

function normalizeAcpToolTitle(title: string): {
  toolName?: string
  summary: string
} {
  const match = ACP_TOOL_TITLE_PATTERN.exec(title.trim())
  if (match === null) {
    return { summary: title }
  }
  const prefix = match[1]
  return {
    ...(prefix !== undefined && prefix !== '' ? { toolName: prefix } : {}),
    summary: title,
  }
}

function asRecord(value: unknown): JsonRpcRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRpcRecord)
    : null
}

export function hasAcpCapability(value: unknown): boolean {
  return (
    value === true ||
    (typeof value === 'object' && value !== null && !Array.isArray(value))
  )
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

interface AcpToolCallInfo {
  toolCallId?: string
  status?: string
  kind?: string
  rawName?: string
  rawTitle?: string
  toolName?: string
  summary: string
  inputPreview?: string
  target?: string
  targetKind?: ProgressTargetKind
  hasExplicitMetadata: boolean
}

const ACP_IDENTIFIER_PATTERN = /^[a-zA-Z0-9_.-]+$/

const ACP_RAW_COMMAND_KEYS = [
  'command',
  'CommandLine',
  'command_line',
  'commandLine',
] as const
const ACP_RAW_EXECUTE_COMMAND_KEYS = [
  'CommandLine',
  'command',
  'command_line',
  'commandLine',
] as const
const ACP_RAW_CWD_KEYS = [
  'cwd',
  'Cwd',
  'WorkingDirectory',
  'working_dir',
  'workingDir',
] as const
const ACP_RAW_FILE_PATH_KEYS = [
  'file_path',
  'filePath',
  'Path',
  'path',
  'filepath',
  'file',
  'target_file',
  'TargetFile',
  'AbsolutePath',
] as const
const ACP_RAW_PATH_KEYS = [
  ...ACP_RAW_FILE_PATH_KEYS,
  'DirectoryPath',
  'SearchDirectory',
  'Cwd',
  'WorkingDirectory',
  'working_dir',
  'workingDir',
  'cwd',
] as const
const ACP_RAW_SEARCH_KEYS = [
  'pattern',
  'Pattern',
  'query',
  'Query',
  'url',
  'Url',
] as const

function firstRawInputValue(
  rawInput: JsonRpcRecord | null,
  keys: readonly string[],
): string | undefined {
  if (rawInput === null) {
    return undefined
  }
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

function extractRawInputExecuteCommand(
  record: JsonRpcRecord | null,
): string | undefined {
  if (record === null) {
    return undefined
  }
  const nested = asRecord(record['toolCall'])
  const sources = [
    asRecord(record['rawInput']),
    asRecord(record['input']),
    asRecord(record['args']),
    asRecord(nested?.['rawInput']),
    asRecord(nested?.['input']),
    asRecord(nested?.['args']),
  ]
  for (const source of sources) {
    const command = firstRawInputValue(source, ACP_RAW_EXECUTE_COMMAND_KEYS)
    if (command !== undefined) {
      return command
    }
  }
  return undefined
}

function hasSafePayloadWorkingDirectory(
  record: JsonRpcRecord | null,
  workspaceCwd?: string,
): boolean {
  if (record === null) {
    return true
  }
  const nested = asRecord(record['toolCall'])
  const sources = [
    asRecord(record['rawInput']),
    asRecord(record['input']),
    asRecord(record['args']),
    asRecord(nested?.['rawInput']),
    asRecord(nested?.['input']),
    asRecord(nested?.['args']),
  ]
  for (const source of sources) {
    if (source === null) {
      continue
    }
    for (const key of ACP_RAW_CWD_KEYS) {
      if (!Object.hasOwn(source, key)) {
        continue
      }
      const value = source[key]
      if (typeof value !== 'string') {
        return false
      }
      if (!isSafeReadOnlyWorkingDirectory(value, workspaceCwd)) {
        return false
      }
    }
  }
  return true
}

export function extractRawExecuteCommand(
  toolCall: JsonRpcRecord | null,
): string | undefined {
  if (toolCall === null) {
    return undefined
  }
  const direct = extractRawInputExecuteCommand(toolCall)
  if (direct !== undefined) {
    return direct
  }
  const nested = asRecord(toolCall['toolCall'])
  const hasRawInput =
    asRecord(toolCall['rawInput']) !== null ||
    asRecord(toolCall['input']) !== null ||
    asRecord(toolCall['args']) !== null ||
    asRecord(nested?.['rawInput']) !== null ||
    asRecord(nested?.['input']) !== null ||
    asRecord(nested?.['args']) !== null
  const kind = firstNonEmptyString(toolCall['kind'], nested?.['kind'])
  const title = firstNonEmptyString(toolCall['title'], nested?.['title'])
  if (
    kind?.toLowerCase() !== 'execute' ||
    hasRawInput ||
    title === undefined ||
    title.toLowerCase() === 'shell'
  ) {
    return undefined
  }
  return title
}

const ACP_EXECUTE_TOOL_NAME_PATTERN =
  /^(?:execute|exec|shell|bash|sh|zsh|dash|ksh|fish|cmd|powershell|pwsh|terminal|run_command|run|command)$/

function isExecuteAcpTool(
  kind?: string,
  toolName?: string,
  rawName?: string,
): boolean {
  if (kind?.toLowerCase() === 'execute') {
    return true
  }
  return [toolName, rawName].some(
    (candidate) =>
      candidate !== undefined &&
      ACP_EXECUTE_TOOL_NAME_PATTERN.test(candidate.toLowerCase()),
  )
}

function sameAcpPath(candidate: string, reference: string): boolean {
  if (candidate === reference) {
    return true
  }
  try {
    return resolve(candidate) === resolve(reference)
  } catch {
    return false
  }
}

/**
 * OpenCode 2.4.x carries tool metadata at the top level of `tool_call` /
 * `tool_call_update` updates, while other ACP agents nest it under `toolCall`.
 * This extractor accepts both shapes and merges raw input/locations into a
 * speakable tool name and summary.
 */
function extractAcpToolCallInfo(
  update: JsonRpcRecord,
  workspaceCwd?: string,
): AcpToolCallInfo {
  const nested = asRecord(update['toolCall'])
  const toolCallId = firstNonEmptyString(
    update['toolCallId'],
    update['id'],
    nested?.['toolCallId'],
    nested?.['id'],
  )
  const status = firstNonEmptyString(update['status'], nested?.['status'])
  const kind = firstNonEmptyString(update['kind'], nested?.['kind'])
  const rawName = firstNonEmptyString(
    update['name'],
    update['toolName'],
    nested?.['name'],
    nested?.['toolName'],
  )
  const rawTitle = firstNonEmptyString(update['title'], nested?.['title'])
  const rawInput =
    asRecord(update['rawInput']) ??
    asRecord(update['input']) ??
    asRecord(nested?.['rawInput']) ??
    asRecord(nested?.['input'])

  const locations = Array.isArray(update['locations'])
    ? update['locations']
    : Array.isArray(nested?.['locations'])
      ? nested['locations']
      : undefined
  const firstLocation = asRecord(locations?.[0])
  const firstLocationPath = firstNonEmptyString(firstLocation?.['path'])

  const normalizedTitle =
    rawTitle !== undefined ? normalizeAcpToolTitle(rawTitle) : undefined
  const hasColonToolPrefix =
    rawTitle !== undefined &&
    normalizedTitle?.toolName !== undefined &&
    rawTitle.trim().startsWith(`${normalizedTitle.toolName}:`)
  let toolName =
    kind === 'execute' && rawName === undefined && !hasColonToolPrefix
      ? 'execute'
      : (normalizedTitle?.toolName ?? rawName ?? kind)
  if (
    toolName === undefined &&
    rawTitle !== undefined &&
    ACP_IDENTIFIER_PATTERN.test(rawTitle)
  ) {
    toolName = rawTitle
  }

  const executeTool = isExecuteAcpTool(kind, toolName, rawName)
  const rawInputCommand = firstRawInputValue(rawInput, ACP_RAW_COMMAND_KEYS)
  const rawInputFilePath = firstRawInputValue(rawInput, ACP_RAW_FILE_PATH_KEYS)
  const rawInputUrl = firstRawInputValue(rawInput, ['url', 'Url'])
  const rawInputCwd = firstRawInputValue(rawInput, ACP_RAW_CWD_KEYS)
  const locationMatchesWorkingDirectory =
    firstLocationPath !== undefined &&
    ((rawInputCwd !== undefined &&
      sameAcpPath(firstLocationPath, rawInputCwd)) ||
      (workspaceCwd !== undefined &&
        sameAcpPath(firstLocationPath, workspaceCwd)))
  const usableLocationPath =
    executeTool && locationMatchesWorkingDirectory
      ? undefined
      : firstLocationPath
  const executeWithoutCommand = executeTool && rawInputCommand === undefined

  const inputPreview =
    rawTitle === undefined || rawTitle === rawName || rawTitle === kind
      ? executeWithoutCommand
        ? undefined
        : firstNonEmptyString(
            rawInputCommand,
            firstRawInputValue(rawInput, ACP_RAW_PATH_KEYS),
            firstRawInputValue(rawInput, ACP_RAW_SEARCH_KEYS),
            firstLocationPath,
          )?.slice(0, 120)
      : undefined

  let summary =
    rawTitle !== undefined && rawTitle !== rawName
      ? normalizedTitle?.summary
      : undefined
  if (
    summary === undefined &&
    toolName !== undefined &&
    inputPreview !== undefined
  ) {
    summary = `${toolName}: ${inputPreview}`
  }
  if (summary === undefined) {
    summary = rawTitle ?? toolName ?? 'Running tool'
  }

  let rawTarget: string | undefined
  let rawTargetKind: ProgressTargetKind | undefined
  if (executeTool) {
    if (rawInputCommand !== undefined) {
      rawTarget = rawInputCommand
      rawTargetKind = 'command'
    } else if (usableLocationPath !== undefined) {
      rawTarget = usableLocationPath
      rawTargetKind = 'file'
    } else if (rawInputFilePath !== undefined) {
      rawTarget = rawInputFilePath
      rawTargetKind = 'file'
    } else if (rawInputUrl !== undefined) {
      rawTarget = rawInputUrl
      rawTargetKind = 'host'
    }
  } else if (usableLocationPath !== undefined) {
    rawTarget = usableLocationPath
    rawTargetKind = 'file'
  } else if (rawInputFilePath !== undefined) {
    rawTarget = rawInputFilePath
    rawTargetKind = 'file'
  } else if (rawInputCommand !== undefined) {
    rawTarget = rawInputCommand
    rawTargetKind = 'command'
  } else if (rawInputUrl !== undefined) {
    rawTarget = rawInputUrl
    rawTargetKind = 'host'
  }
  if (
    rawTarget === undefined &&
    rawTitle !== undefined &&
    normalizedTitle?.toolName !== undefined &&
    /^(?:bash|sh|zsh|shell|terminal|exec|command|cmd|run|execute)$/i.test(
      normalizedTitle.toolName,
    )
  ) {
    const titleCommand = ACP_TOOL_TITLE_PATTERN.exec(rawTitle.trim())?.[2]
    if (titleCommand !== undefined && titleCommand.trim() !== '') {
      rawTarget = titleCommand.trim()
      rawTargetKind = 'command'
    }
  }
  const target =
    rawTarget !== undefined && rawTargetKind !== undefined
      ? sanitizeProgressTarget(rawTargetKind, rawTarget)
      : undefined
  const targetKind = target === undefined ? undefined : rawTargetKind

  return {
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(rawName !== undefined ? { rawName } : {}),
    ...(rawTitle !== undefined ? { rawTitle } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(targetKind !== undefined ? { targetKind } : {}),
    summary: sanitizeProgressSummary(summary, workspaceCwd),
    hasExplicitMetadata:
      rawTitle !== undefined ||
      rawName !== undefined ||
      kind !== undefined ||
      inputPreview !== undefined,
  }
}

const ACP_WRITE_TOOL_NAME_PATTERN =
  /^(?:write|edit|patch|multi_edit|apply_diff|create_file|delete|remove|move|rename|shell|bash|sh|zsh|cmd|powershell|pwsh|terminal|exec|run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file)$/
const ACP_FILE_MUTATION_TOOL_NAME_PATTERN =
  /^(?:write|edit|patch|multi_edit|apply_diff|create_file|delete|remove|move|rename|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file)$/

function isFileMutationAcpTool(
  kind?: string,
  toolName?: string,
  rawName?: string,
): boolean {
  const normalizedKind = kind?.toLowerCase()
  if (
    normalizedKind === 'edit' ||
    normalizedKind === 'write' ||
    normalizedKind === 'delete' ||
    normalizedKind === 'move'
  ) {
    return true
  }
  return [toolName, rawName].some(
    (candidate) =>
      candidate !== undefined &&
      ACP_FILE_MUTATION_TOOL_NAME_PATTERN.test(candidate.toLowerCase()),
  )
}

function isWriteOrExecuteAcpTool(
  kind?: string,
  toolName?: string,
  rawName?: string,
): boolean {
  const normalizedKind = kind?.toLowerCase()
  if (
    normalizedKind === 'edit' ||
    normalizedKind === 'write' ||
    normalizedKind === 'delete' ||
    normalizedKind === 'move' ||
    normalizedKind === 'execute'
  ) {
    return true
  }
  return [toolName, rawName].some(
    (candidate) =>
      candidate !== undefined &&
      ACP_WRITE_TOOL_NAME_PATTERN.test(candidate.toLowerCase()),
  )
}

function isSessionInOtherFolder(
  error: unknown,
  sessionId: string,
  cwd: string,
): boolean {
  if (!(error instanceof AcpRequestError) || error.rpcCode !== -32602) {
    return false
  }
  const data = asRecord(error.data)
  return (
    data !== null &&
    data['sessionId'] === sessionId &&
    typeof data['cwd'] === 'string' &&
    data['cwd'] === cwd
  )
}

function isRecoverableAcpSessionError(error: unknown): boolean {
  if (!(error instanceof AcpRequestError)) {
    return false
  }
  if (error.rpcCode === -32000) {
    return false
  }
  if (error.rpcCode === -32602 || error.rpcCode === -32002) {
    return true
  }
  const message = error.message.toLowerCase()
  return (
    /\bsession\b[^\n]{0,80}\b(?:not found|does not exist|unknown|missing|invalid|expired)\b/.test(
      message,
    ) ||
    /\b(?:unknown|invalid|missing|expired) session\b/.test(message) ||
    /\b(?:wrong|different|other)\s+(?:cwd|folder|workspace|directory)\b/.test(
      message,
    )
  )
}

interface AcpConfigOptionView {
  id: string
  category?: string
  currentValue?: string
  advertised: Array<{ value: string; id?: string }>
}

function parseAcpConfigOptions(
  result: JsonRpcRecord | null,
): AcpConfigOptionView[] {
  const raw = result?.['configOptions']
  if (!Array.isArray(raw)) {
    return []
  }
  const options: AcpConfigOptionView[] = []
  for (const item of raw) {
    const record = asRecord(item)
    if (record === null) {
      continue
    }
    const id = firstNonEmptyString(record['id'])
    if (id === undefined) {
      continue
    }
    const category = firstNonEmptyString(record['category'])
    const currentValue = firstNonEmptyString(record['currentValue'])
    const advertised: Array<{ value: string; id?: string }> = []
    const pushAdvertisedOption = (rawOption: unknown): void => {
      if (typeof rawOption === 'string') {
        if (rawOption.trim() !== '') {
          advertised.push({ value: rawOption.trim() })
        }
        return
      }
      const option = asRecord(rawOption)
      if (option === null) {
        return
      }
      const optionId = firstNonEmptyString(option['id'])
      const value = firstNonEmptyString(option['value']) ?? optionId
      if (value === undefined) {
        return
      }
      advertised.push({
        value,
        ...(optionId !== undefined ? { id: optionId } : {}),
      })
    }
    if (Array.isArray(record['options'])) {
      for (const rawOption of record['options']) {
        const optionRecord = asRecord(rawOption)
        if (optionRecord !== null && Array.isArray(optionRecord['options'])) {
          for (const groupedOption of optionRecord['options']) {
            pushAdvertisedOption(groupedOption)
          }
          continue
        }
        pushAdvertisedOption(rawOption)
      }
    }
    options.push({
      id,
      ...(category !== undefined ? { category } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      advertised,
    })
  }
  return options
}

function classifyOpenCodeProviderFailure(error: unknown): {
  code: 'OPENCODE_PROVIDER_LIMIT' | 'OPENCODE_FREE_MODEL_REFUSED'
  message: string
} | null {
  const text = error instanceof Error ? error.message : String(error)
  const data = error instanceof AcpRequestError ? asRecord(error.data) : null
  const errorName =
    data !== null && typeof data['errorName'] === 'string'
      ? data['errorName']
      : undefined
  const providerLimit =
    (errorName !== undefined &&
      (OPENCODE_PROVIDER_LIMIT_NAMES as readonly string[]).includes(
        errorName,
      )) ||
    OPENCODE_PROVIDER_LIMIT_NAMES.some((name) => text.includes(name))
  const freeModelTraining = FREE_MODEL_TRAINING_PATTERN.test(text)

  if (!providerLimit && !freeModelTraining) {
    return null
  }

  const freeModel =
    freeModelTraining ||
    errorName === 'provider.free-limit' ||
    text.includes('provider.free-limit')
  if (freeModel) {
    return {
      code: 'OPENCODE_FREE_MODEL_REFUSED',
      message:
        'OpenCode refused the request because the free model may train on request data. ' +
        'Configure a paid model in opencode.json and retry.',
    }
  }
  return {
    code: 'OPENCODE_PROVIDER_LIMIT',
    message:
      `OpenCode reached a provider limit${errorName === undefined ? '' : ` (${errorName})`}. ` +
      'Retry later and check your plan or provider credits.',
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/**
 * Agent Client Protocol v1 client over newline-delimited JSON-RPC 2.0 stdio.
 *
 * `startRun` returns as soon as the process is spawned; initialize/session/
 * prompt run in the background so the Alexa Wait-with-Budget window is not
 * blocked by protocol handshakes.
 */
interface ConnectionTurn {
  onUpdate(update: JsonRpcRecord): void
  onPermissionRequest(id: unknown, params: JsonRpcRecord): void
  onProcessError(error: Error): void
  onProcessClose(code: number | null): void
}

class AcpConnection implements PoolableAcpConnection {
  readonly child: ChildProcess
  readonly command: string
  sessionId = ''
  antigravitySession = false
  sessionResult: JsonRpcRecord | null = null
  stderr = ''
  private readonly pending = new Map<number, PendingRequest>()
  private nextRequestId = 2
  private activeTurn: ConnectionTurn | null = null
  private readonly lines
  private closed = false
  private terminating: Promise<void> | null = null

  constructor(child: ChildProcess, command: string) {
    this.child = child
    this.command = command
    if (child.stdout !== null) {
      this.lines = createInterface({ input: child.stdout })
      this.lines.on('line', (line) => this.handleLine(line))
    }
    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer) => {
        this.stderr = tail(this.stderr + chunk.toString('utf8'), 500)
      })
    }
    child.stdin?.on('error', () => {
      // The process may disappear mid-write; the close handler reports it.
    })
    child.on('error', (error) => {
      this.rejectAllPending(error.message)
      this.activeTurn?.onProcessError(error)
    })
    child.on('close', (code) => {
      this.closed = true
      this.lines?.close()
      this.rejectAllPending(`ACP process exited with code ${String(code)}`)
      this.activeTurn?.onProcessClose(code)
    })
  }

  get pendingCount(): number {
    return this.pending.size
  }

  attachTurn(turn: ConnectionTurn): void {
    this.activeTurn = turn
  }

  detachTurn(turn: ConnectionTurn): void {
    if (this.activeTurn === turn) {
      this.activeTurn = null
    }
  }

  isAlive(): boolean {
    return (
      !this.closed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.child.stdin !== null &&
      !this.child.stdin.destroyed
    )
  }

  setActive(active: boolean): void {
    const streamRef = (stream: unknown, method: 'ref' | 'unref'): void => {
      if (
        stream !== null &&
        typeof stream === 'object' &&
        method in stream &&
        typeof (stream as Record<string, unknown>)[method] === 'function'
      ) {
        ;((stream as Record<string, unknown>)[method] as () => void).call(
          stream,
        )
      }
    }
    if (active) {
      streamRef(this.child, 'ref')
      streamRef(this.child.stdout, 'ref')
      streamRef(this.child.stderr, 'ref')
    } else {
      streamRef(this.child, 'unref')
      streamRef(this.child.stdout, 'unref')
      streamRef(this.child.stderr, 'unref')
    }
  }

  write(message: JsonRpcRecord): boolean {
    if (
      this.child.stdin === null ||
      this.child.stdin.destroyed ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return false
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  respondResult(id: unknown, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: unknown, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!this.isAlive()) {
      return Promise.reject(
        new DriverError(
          'ACP_PROCESS_EXITED',
          `ACP process is not available for "${method}"`,
        ),
      )
    }
    const id = this.nextRequestId
    this.nextRequestId += 1
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const entry: PendingRequest = {
        resolve: (value) => {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
          }
          resolveRequest(value)
        },
        reject: (error) => {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
          }
          rejectRequest(error)
        },
      }
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          rejectRequest(
            new DriverError(
              'ACP_REQUEST_TIMEOUT',
              `ACP request "${method}" timed out after ${timeoutMs} ms`,
            ),
          )
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
      if (!this.write({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id)
        entry.reject(
          new DriverError(
            'ACP_PROCESS_EXITED',
            `ACP process is not available for "${method}"`,
          ),
        )
      }
    })
  }

  rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.reject(new DriverError('ACP_PROCESS_EXITED', reason))
    }
  }

  async terminate(): Promise<void> {
    if (this.terminating !== null) {
      return this.terminating
    }
    this.terminating = (async () => {
      this.closed = true
      this.lines?.close()
      this.rejectAllPending('ACP process terminated')
      if (this.child.exitCode === null && this.child.signalCode === null) {
        await terminateChild(this.child)
      }
    })()
    return this.terminating
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '') {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    const message = asRecord(parsed)
    if (message === null) {
      return
    }
    this.handleMessage(message)
  }

  private handleMessage(message: JsonRpcRecord): void {
    const method = message['method']
    if (typeof method === 'string') {
      const params = asRecord(message['params']) ?? {}
      const id = message['id']
      if (id !== undefined && id !== null) {
        if (method === 'session/request_permission') {
          this.activeTurn?.onPermissionRequest(id, params)
        } else {
          this.respondError(id, -32601, `Method not found: ${method}`)
        }
      } else if (method === 'session/update') {
        const update = asRecord(params['update'])
        if (update !== null) {
          this.activeTurn?.onUpdate(update)
        }
      }
      return
    }

    const id = message['id']
    if (typeof id === 'number') {
      const entry = this.pending.get(id)
      if (entry !== undefined) {
        this.pending.delete(id)
        if (message['error'] !== undefined) {
          const error = asRecord(message['error'])
          const text =
            typeof error?.['message'] === 'string'
              ? error['message']
              : 'Unknown JSON-RPC error'
          const rpcCode =
            typeof error?.['code'] === 'number' ? error['code'] : -32603
          entry.reject(new AcpRequestError(rpcCode, text, error?.['data']))
        } else {
          entry.resolve(message['result'])
        }
      }
    }
  }
}

export interface AcpDriverOptions {
  pool?: AcpProcessPool<AcpConnection>
  maxIdleProcesses?: number
}

export class AcpDriver implements AgentDriver {
  readonly kind = 'acp'
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: false,
    approvalGate: true,
  }
  private readonly pool: AcpProcessPool<AcpConnection>

  constructor(options: AcpDriverOptions = {}) {
    this.pool =
      options.pool ??
      new AcpProcessPool<AcpConnection>({
        maxIdleProcesses: options.maxIdleProcesses ?? 4,
      })
  }

  async healthcheck(
    config: Record<string, unknown>,
  ): Promise<HealthcheckResult> {
    const parsed = AcpConfigSchema.safeParse(config)
    if (!parsed.success) {
      return {
        ok: false,
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      }
    }
    const { command, healthcheckArgs } = parsed.data

    if (healthcheckArgs === undefined) {
      return isExecutableAvailable(command)
        ? { ok: true, detail: `Found executable: ${command}` }
        : {
            ok: false,
            detail: `Executable not found or not executable: ${command}`,
          }
    }

    return await new Promise<HealthcheckResult>((resolveResult) => {
      let settled = false
      let stderr = ''
      let child
      try {
        child = spawn(command, healthcheckArgs, {
          shell: false,
          env: buildSpawnEnv(parsed.data.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolveResult({ ok: false, detail: (error as Error).message })
        return
      }

      const finish = (result: HealthcheckResult): void => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolveResult(result)
        }
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ ok: false, detail: 'ACP healthcheck timed out (3000 ms)' })
      }, 3000)
      timer.unref?.()
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        finish({ ok: false, detail: error.message })
      })
      child.on('close', (code) => {
        finish(
          code === 0
            ? { ok: true, detail: `${command} healthcheck exited 0` }
            : {
                ok: false,
                detail: tail(stderr, 500) || `Exited with code ${String(code)}`,
              },
        )
      })
    })
  }

  async disposeSession(externalSessionId: string): Promise<void> {
    await this.pool.disposeSession(externalSessionId)
  }

  async shutdown(): Promise<void> {
    await this.pool.shutdown()
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void,
  ): Promise<RunHandle> {
    const config = AcpConfigSchema.parse(rawConfig)
    ensureWorkspaceDirectory(input.cwd)
    const absoluteCwd = resolve(input.cwd ?? process.cwd())
    const spawnEnv = buildSpawnEnv(config.env)
    const envRecord: Record<string, string> = {}
    for (const [key, value] of Object.entries(spawnEnv)) {
      if (typeof value === 'string') {
        envRecord[key] = value
      }
    }
    const keyBase = {
      command: config.command,
      args: config.args,
      cwd: absoluteCwd,
      securityMode: input.securityMode,
      ...(config.sessionMode !== undefined
        ? { sessionMode: config.sessionMode }
        : {}),
      ...(config.model !== undefined ? { model: config.model } : {}),
      ...(config.effort !== undefined ? { effort: config.effort } : {}),
      requireMidRunPin: config.requireMidRunPin,
      ...(config.antigravityDialect !== undefined
        ? { antigravityDialect: config.antigravityDialect }
        : {}),
      deferReadOnlyExecuteStub: config.deferReadOnlyExecuteStub,
      env: envRecord,
      mcpServers: config.mcpServers,
    }
    const keepAliveMs = config.keepAliveMs
    const inputSessionId = input.externalSessionId?.trim() ?? ''
    let connection: AcpConnection | undefined
    let reused = false
    if (keepAliveMs > 0 && inputSessionId !== '') {
      const acquired = this.pool.acquire(
        buildAcpPoolKey({ ...keyBase, sessionId: inputSessionId }),
      )
      if (acquired !== undefined) {
        connection = acquired
        reused = true
      }
    }
    if (connection === undefined) {
      let child
      try {
        child = spawn(config.command, config.args, {
          cwd: input.cwd,
          shell: false,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        throw new DriverError(
          'ACP_START_FAILED',
          `Failed to spawn "${config.command}": ${(error as Error).message}`,
        )
      }
      connection = new AcpConnection(child, config.command)
    }
    const conn = connection
    conn.setActive(true)

    let settled = false
    let cancelled = false
    let cleanCompletion = false
    let turnClosed = false
    let sessionId: string | undefined = reused ? inputSessionId : undefined
    let sessionGeneration: number | undefined =
      inputSessionId !== ''
        ? this.pool.generationForSession(inputSessionId)
        : undefined
    let sessionResult: JsonRpcRecord | null = reused ? conn.sessionResult : null
    let antigravitySession = reused
      ? conn.antigravitySession
      : config.antigravityDialect === true
    let accumulatedText = ''
    let promptStarted = false
    const pendingApprovals = new Map<
      string,
      {
        rpcId: unknown
        allowOption?: JsonRpcRecord
        rejectOption?: JsonRpcRecord
      }
    >()
    const toolCalls = new Map<
      string,
      {
        toolName?: string
        rawName?: string
        kind?: string
        summary?: string
        target?: string
        targetKind?: ProgressTargetKind
        emittedCount: number
        safeExecute: boolean
        awaitingExecuteCommand: boolean
      }
    >()
    let cancelPromise: Promise<void> | null = null

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event)
      }
    }

    const fail = (code: string, message: string): void => {
      if (settled) {
        return
      }
      emitOnce({ type: 'error', code, message, recoverable: false })
      settled = true
    }

    const findUnresolvedExecuteStub = ():
      readonly [string, { summary?: string }] | undefined => {
      for (const [toolCallId, state] of toolCalls) {
        if (state.awaitingExecuteCommand) {
          return [toolCallId, state] as const
        }
      }
      return undefined
    }

    const failUnresolvedExecuteStub = (): boolean => {
      const unresolved = findUnresolvedExecuteStub()
      if (unresolved === undefined) {
        return false
      }
      const [toolCallId, state] = unresolved
      emitOnce({
        type: 'needs_approval',
        approvalId: toolCallId !== '' ? toolCallId : 'acp-readonly-violation',
        summary: sanitizeProgressSummary(state.summary ?? 'shell', input.cwd),
      })
      cleanCompletion = false
      settled = true
      void conn.terminate()
      return true
    }

    const completeTurn = (rawText: string): void => {
      if (settled || cancelled) {
        return
      }
      if (failUnresolvedExecuteStub()) {
        return
      }
      emit({ type: 'completed', rawText })
      cleanCompletion = true
      settled = true
    }

    const resolveHeldApproval = (
      approvalId: string,
      approved: boolean,
    ): void => {
      const held = pendingApprovals.get(approvalId)
      if (held === undefined) {
        return
      }
      pendingApprovals.delete(approvalId)
      const option = approved ? held.allowOption : held.rejectOption
      const optionId = option?.['optionId']
      if (typeof optionId === 'string') {
        conn.respondResult(held.rpcId, {
          outcome: { outcome: 'selected', optionId },
        })
      } else {
        conn.respondResult(held.rpcId, { outcome: { outcome: 'cancelled' } })
      }
    }

    const rejectAllHeldApprovals = (): void => {
      for (const [approvalId] of [...pendingApprovals]) {
        resolveHeldApproval(approvalId, false)
      }
    }

    const handlePermissionRequest = (
      id: unknown,
      params: JsonRpcRecord,
    ): void => {
      const toolCall = asRecord(params['toolCall'])
      const toolKind =
        typeof toolCall?.['kind'] === 'string' ? toolCall['kind'] : undefined
      const rawTitle =
        typeof toolCall?.['title'] === 'string'
          ? toolCall['title']
          : 'Write/execute permission requested'
      const permissionRawName = firstNonEmptyString(
        toolCall?.['name'],
        toolCall?.['toolName'],
      )
      const permissionToolName =
        typeof toolCall?.['title'] === 'string'
          ? normalizeAcpToolTitle(toolCall['title']).toolName
          : undefined
      const title = sanitizeProgressSummary(rawTitle, input.cwd)
      const rawOptions = Array.isArray(params['options'])
        ? params['options']
        : []
      const options = rawOptions
        .map((option) => asRecord(option))
        .filter((option): option is JsonRpcRecord => option !== null)
      const allowOption = options.find(
        (option) =>
          option['kind'] === 'allow_once' || option['kind'] === 'allow_always',
      )
      const rejectOption = options.find(
        (option) =>
          option['kind'] === 'reject_once' ||
          option['kind'] === 'reject_always',
      )

      const selectOption = (option: JsonRpcRecord | undefined): void => {
        const optionId = option?.['optionId']
        if (typeof optionId === 'string') {
          conn.respondResult(id, { outcome: { outcome: 'selected', optionId } })
        } else {
          conn.respondResult(id, { outcome: { outcome: 'cancelled' } })
        }
      }

      if (input.securityMode === 'auto') {
        selectOption(allowOption)
        return
      }

      const readOnlyKind =
        toolKind === 'read' || toolKind === 'search' || toolKind === 'think'
      if (
        input.securityMode === 'read-only' &&
        readOnlyKind &&
        allowOption !== undefined
      ) {
        selectOption(allowOption)
        return
      }

      if (input.securityMode === 'read-only') {
        const rawCommand = extractRawExecuteCommand(toolCall)
        if (
          isExecuteAcpTool(toolKind, permissionToolName, permissionRawName) &&
          !isFileMutationAcpTool(
            toolKind,
            permissionToolName,
            permissionRawName,
          ) &&
          rawCommand !== undefined &&
          isSafeReadOnlyShellCommand(rawCommand, input.cwd) &&
          hasSafePayloadWorkingDirectory(toolCall, input.cwd) &&
          allowOption !== undefined
        ) {
          const permissionToolCallId = firstNonEmptyString(
            toolCall?.['toolCallId'],
            toolCall?.['id'],
          )
          if (permissionToolCallId !== undefined) {
            const state = toolCalls.get(permissionToolCallId)
            if (state !== undefined) {
              toolCalls.set(permissionToolCallId, {
                ...state,
                safeExecute: true,
                awaitingExecuteCommand: false,
              })
            }
          }
          selectOption(allowOption)
          return
        }
        // The subprocess is told "no" immediately; JobManager fails closed when
        // it receives the matching needs_approval event.
        selectOption(rejectOption)
        emitOnce({
          type: 'needs_approval',
          approvalId: String(id),
          summary: title,
        })
        return
      }

      // confirm-write: the pre-flight PIN already authorized this turn, so the
      // default is to allow. Opt-in `requireMidRunPin` holds the request open
      // for a second verbal PIN via RunHandle.respondApproval.
      if (config.requireMidRunPin) {
        pendingApprovals.set(String(id), {
          rpcId: id,
          ...(allowOption !== undefined ? { allowOption } : {}),
          ...(rejectOption !== undefined ? { rejectOption } : {}),
        })
        emitOnce({
          type: 'needs_approval',
          approvalId: String(id),
          summary: title,
        })
        return
      }
      selectOption(allowOption)
    }

    const handleSessionUpdate = (update: JsonRpcRecord): void => {
      const updateType = update['sessionUpdate']
      if (updateType === 'session_info_update') {
        const meta = asRecord(update['_meta'])
        if (meta !== null && Object.hasOwn(meta, 'opencode/retry')) {
          const retry = meta['opencode/retry']
          if (retry !== null && retry !== undefined) {
            emitOnce({ type: 'progress', summary: 'OpenCode is retrying…' })
          }
        }
        // Unknown OpenCode metadata (compaction, child sessions, ...) is
        // intentionally ignored: it has no value for headless voice runs.
        return
      }
      if (
        updateType === 'agent_message_chunk' ||
        updateType === 'agent_message'
      ) {
        // Agents may replay prior turns as ordinary updates while answering
        // `session/load`. Ignore everything before the new `session/prompt`.
        if (!promptStarted) {
          return
        }
        const content = asRecord(update['content'])
        if (
          content?.['type'] === 'text' &&
          typeof content['text'] === 'string'
        ) {
          accumulatedText += content['text']
        } else if (typeof update['text'] === 'string') {
          accumulatedText += update['text']
        }
        if (isHermesNoProvider(accumulatedText) && !settled) {
          emitOnce({
            type: 'error',
            code: 'HERMES_NO_PROVIDER',
            message: HERMES_NO_PROVIDER_MESSAGE,
            recoverable: true,
          })
          settled = true
        }
        return
      }
      if (updateType === 'tool_call' || updateType === 'tool_call_update') {
        // Replayed tool calls must not emit progress, touch tool state, or
        // trigger the read-only guard for the new turn.
        if (!promptStarted) {
          return
        }
        const info = extractAcpToolCallInfo(update, input.cwd)
        const previous =
          info.toolCallId !== undefined
            ? toolCalls.get(info.toolCallId)
            : undefined
        const effectiveToolName: string | undefined =
          info.rawName === undefined && info.toolName === 'execute'
            ? (previous?.toolName ?? info.toolName)
            : (info.toolName ?? previous?.toolName)
        const effectiveRawName = info.rawName ?? previous?.rawName
        const effectiveKind = info.kind ?? previous?.kind
        let effectiveSummary =
          (info.hasExplicitMetadata ? info.summary : undefined) ??
          previous?.summary ??
          'Running tool'
        const effectiveTarget = info.target ?? previous?.target
        const effectiveTargetKind = info.targetKind ?? previous?.targetKind
        let safeExecute =
          updateType === 'tool_call_update'
            ? (previous?.safeExecute ?? false)
            : false
        let awaitingExecuteCommand = previous?.awaitingExecuteCommand ?? false

        if (
          updateType === 'tool_call' &&
          previous?.awaitingExecuteCommand === true
        ) {
          cleanCompletion = false
          emitOnce({
            type: 'needs_approval',
            approvalId: info.toolCallId ?? 'acp-readonly-violation',
            summary: sanitizeProgressSummary(
              previous.summary ?? 'shell',
              input.cwd,
            ),
          })
          settled = true
          void conn.terminate()
          return
        }

        const saveState = (emittedCount: number): void => {
          if (info.toolCallId === undefined) {
            return
          }
          toolCalls.set(info.toolCallId, {
            ...(effectiveToolName !== undefined
              ? { toolName: effectiveToolName }
              : {}),
            ...(effectiveRawName !== undefined
              ? { rawName: effectiveRawName }
              : {}),
            ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
            ...(effectiveTarget !== undefined
              ? { target: effectiveTarget }
              : {}),
            ...(effectiveTargetKind !== undefined
              ? { targetKind: effectiveTargetKind }
              : {}),
            summary: awaitingExecuteCommand
              ? (previous?.summary ?? effectiveSummary)
              : effectiveSummary,
            emittedCount,
            safeExecute,
            awaitingExecuteCommand,
          })
        }

        const terminalToolStatus =
          info.status === 'completed' ||
          info.status === 'failed' ||
          info.status === 'cancelled'

        // Ask for approval (and fail closed) before any write/execute tool can
        // run in read-only mode. OpenCode 2.x does not emit
        // session/request_permission for these tools by default. When
        // OpenCodeDriver enables the verified read-only permission gate, an
        // execute stub with only cwd is deferred until its command arrives.
        if (
          input.securityMode === 'read-only' &&
          isWriteOrExecuteAcpTool(
            effectiveKind,
            effectiveToolName,
            effectiveRawName,
          )
        ) {
          const executeTool = isExecuteAcpTool(
            effectiveKind,
            effectiveToolName,
            effectiveRawName,
          )
          const fileMutationTool = isFileMutationAcpTool(
            effectiveKind,
            effectiveToolName,
            effectiveRawName,
          )
          const rawCommand = extractRawInputExecuteCommand(update)
          const safePayloadCwd = hasSafePayloadWorkingDirectory(
            update,
            input.cwd,
          )
          const commandAllowed =
            executeTool &&
            !fileMutationTool &&
            safePayloadCwd &&
            ((rawCommand !== undefined &&
              isSafeReadOnlyShellCommand(rawCommand, input.cwd)) ||
              (rawCommand === undefined &&
                updateType === 'tool_call_update' &&
                safeExecute))
          if (commandAllowed) {
            safeExecute = true
            awaitingExecuteCommand = false
            if (
              info.rawTitle === undefined &&
              info.inputPreview !== undefined
            ) {
              effectiveSummary = sanitizeProgressSummary(
                info.inputPreview,
                input.cwd,
              )
            }
          } else if (
            config.deferReadOnlyExecuteStub &&
            info.toolCallId !== undefined &&
            executeTool &&
            !fileMutationTool &&
            rawCommand === undefined &&
            safePayloadCwd &&
            !terminalToolStatus
          ) {
            safeExecute = false
            awaitingExecuteCommand = true
          } else {
            safeExecute = false
            awaitingExecuteCommand = false
            if (previous?.awaitingExecuteCommand === true) {
              effectiveSummary = previous.summary ?? 'shell'
            } else if (
              info.rawTitle === undefined &&
              previous?.summary !== undefined
            ) {
              effectiveSummary = previous.summary
            }
            saveState(previous?.emittedCount ?? 0)
            emitOnce({
              type: 'needs_approval',
              approvalId: info.toolCallId ?? 'acp-readonly-violation',
              summary: effectiveSummary,
            })
            settled = true
            void conn.terminate()
            return
          }
        }

        // Completion/failure is a status transition, not a new tool step.
        if (
          updateType === 'tool_call_update' &&
          previous !== undefined &&
          terminalToolStatus
        ) {
          saveState(previous.emittedCount)
          return
        }

        // A distinct toolCallId must increment tool_call_count at most once.
        // Subsequent updates for the same call only merge metadata (e.g., the
        // first in_progress update supplying a real title after a bare call).
        if (updateType === 'tool_call_update' && previous !== undefined) {
          const targetEnriched =
            (previous.target === undefined && effectiveTarget !== undefined) ||
            (previous.targetKind !== 'command' &&
              effectiveTargetKind === 'command')
          if (targetEnriched && previous.emittedCount > 0) {
            saveState(previous.emittedCount)
            emitOnce({
              type: 'progress',
              ...(effectiveToolName !== undefined
                ? { toolName: effectiveToolName }
                : {}),
              summary: effectiveSummary,
              ...(effectiveTarget !== undefined &&
              effectiveTargetKind !== undefined
                ? { target: effectiveTarget, targetKind: effectiveTargetKind }
                : {}),
              isUpdate: true,
            })
            return
          }
          if (!targetEnriched) {
            const previousHasStableSummary =
              previous.summary !== undefined &&
              previous.summary !== 'Running tool'
            const sameOrKnownTool =
              effectiveToolName === previous.toolName ||
              previous.toolName !== undefined
            if (
              previous.emittedCount > 0 &&
              (!info.hasExplicitMetadata ||
                (effectiveToolName === previous.toolName &&
                  effectiveSummary === previous.summary) ||
                (previousHasStableSummary && sameOrKnownTool))
            ) {
              saveState(previous.emittedCount)
              return
            }
          }
        }

        saveState((previous?.emittedCount ?? 0) + 1)
        emitOnce({
          type: 'progress',
          ...(effectiveToolName !== undefined
            ? { toolName: effectiveToolName }
            : {}),
          summary: effectiveSummary,
          ...(effectiveTarget !== undefined && effectiveTargetKind !== undefined
            ? { target: effectiveTarget, targetKind: effectiveTargetKind }
            : {}),
        })
      }
    }

    const isPreservedSessionConfigError = (error: unknown): boolean => {
      if (!(error instanceof AcpRequestError)) {
        return true
      }
      if (error.rpcCode === -32000) {
        return true
      }
      const classification = classifyAntigravityRpcError({
        rpcCode: error.rpcCode,
        message: error.message,
        data: error.data,
      })
      return (
        classification !== null &&
        classification.code !== 'ANTIGRAVITY_MODEL_INVALID'
      )
    }

    const isSessionConfigRejection = (error: AcpRequestError): boolean => {
      if (error.rpcCode === -32602) {
        return true
      }
      const classification = classifyAntigravityRpcError({
        rpcCode: error.rpcCode,
        message: error.message,
        data: error.data,
      })
      if (classification?.code === 'ANTIGRAVITY_MODEL_INVALID') {
        return true
      }
      return (
        /\b(?:unknown|invalid|unsupported|not found|missing)\b/i.test(
          error.message,
        ) &&
        /\b(?:model|effort|option|level|thought_level|reasoning_effort)\b/i.test(
          error.message,
        )
      )
    }

    const modelInvalidError = (model: string): DriverError =>
      antigravitySession
        ? new DriverError(
            'ANTIGRAVITY_MODEL_INVALID',
            "Antigravity rejected the configured model. Run 'agy models' on the bridge host to list valid models.",
          )
        : new DriverError(
            'ACP_MODEL_INVALID',
            `The ACP agent rejected the configured model "${model}".`,
          )

    const optionUnsupportedError = (
      effort: string,
      reason: 'missing' | 'invalid' | 'rejected',
    ): DriverError => {
      if (antigravitySession) {
        return new DriverError(
          'ANTIGRAVITY_OPTION_UNSUPPORTED',
          reason === 'invalid'
            ? `Antigravity does not support effort level "${effort}" for the active model.`
            : reason === 'rejected'
              ? `Antigravity rejected effort level "${effort}" for the active model.`
              : `Antigravity does not support the effort option "${effort}" for the active model.`,
        )
      }
      return new DriverError(
        'ACP_OPTION_UNSUPPORTED',
        reason === 'invalid'
          ? `The ACP agent does not support effort level "${effort}" for the active model.`
          : reason === 'rejected'
            ? `The ACP agent rejected effort level "${effort}" for the active model.`
            : `The ACP agent does not support the effort option "${effort}" for the active model.`,
      )
    }

    const applySessionConfiguration = async (): Promise<void> => {
      if (
        settled ||
        cancelled ||
        sessionId === undefined ||
        (config.sessionMode === undefined &&
          config.model === undefined &&
          config.effort === undefined)
      ) {
        return
      }
      const activeSessionId = sessionId

      if (config.sessionMode !== undefined) {
        const wantedMode = config.sessionMode
        const modeOption = parseAcpConfigOptions(sessionResult).find(
          (option) => option.category === 'mode' || option.id === 'mode',
        )
        let applied = false
        if (modeOption !== undefined) {
          const match = modeOption.advertised.find(
            (option) => option.value === wantedMode || option.id === wantedMode,
          )
          if (match !== undefined) {
            applied = true
            if (modeOption.currentValue !== wantedMode) {
              try {
                const result = asRecord(
                  await conn.request('session/set_config_option', {
                    sessionId: activeSessionId,
                    configId: modeOption.id,
                    value: match.value,
                  }),
                )
                if (result !== null && Array.isArray(result['configOptions'])) {
                  sessionResult = {
                    ...(sessionResult ?? {}),
                    configOptions: result['configOptions'],
                  }
                }
              } catch (error) {
                if (
                  !(error instanceof AcpRequestError) ||
                  error.rpcCode === -32000
                ) {
                  throw error
                }
                // Mode selection is best-effort; the hard read-only guard still protects the workspace.
              }
              if (settled || cancelled) {
                return
              }
            }
          }
        }
        if (!applied) {
          const modes = asRecord(sessionResult?.['modes'])
          const availableModes = Array.isArray(modes?.['availableModes'])
            ? modes['availableModes']
            : []
          const available = availableModes.some(
            (entry) => asRecord(entry)?.['id'] === wantedMode,
          )
          const currentModeId = firstNonEmptyString(modes?.['currentModeId'])
          if (available && currentModeId !== wantedMode) {
            try {
              const result = asRecord(
                await conn.request('session/set_mode', {
                  sessionId: activeSessionId,
                  modeId: wantedMode,
                }),
              )
              if (result !== null && Array.isArray(result['configOptions'])) {
                sessionResult = {
                  ...(sessionResult ?? {}),
                  configOptions: result['configOptions'],
                }
              }
            } catch (error) {
              if (
                !(error instanceof AcpRequestError) ||
                error.rpcCode === -32000
              ) {
                throw error
              }
              // Mode selection is best-effort; the hard read-only guard still protects the workspace.
            }
          }
        }
        if (settled || cancelled) {
          return
        }
      }

      if (config.model !== undefined) {
        if (settled || cancelled) {
          return
        }
        const wantedModel = config.model
        const modelOption = parseAcpConfigOptions(sessionResult).find(
          (option) => option.category === 'model' || option.id === 'model',
        )
        try {
          if (modelOption !== undefined) {
            if (modelOption.currentValue !== wantedModel) {
              const result = asRecord(
                await conn.request('session/set_config_option', {
                  sessionId: activeSessionId,
                  configId: modelOption.id,
                  value: wantedModel,
                }),
              )
              if (result !== null && Array.isArray(result['configOptions'])) {
                sessionResult = {
                  ...(sessionResult ?? {}),
                  configOptions: result['configOptions'],
                }
              }
            }
          } else if (
            sessionResult?.['models'] !== undefined &&
            sessionResult['models'] !== null
          ) {
            const result = asRecord(
              await conn.request('session/set_model', {
                sessionId: activeSessionId,
                modelId: wantedModel,
              }),
            )
            if (result !== null && Array.isArray(result['configOptions'])) {
              sessionResult = {
                ...(sessionResult ?? {}),
                configOptions: result['configOptions'],
              }
            }
          } else {
            const result = asRecord(
              await conn.request('session/set_config_option', {
                sessionId: activeSessionId,
                configId: 'model',
                value: wantedModel,
              }),
            )
            if (result !== null && Array.isArray(result['configOptions'])) {
              sessionResult = {
                ...(sessionResult ?? {}),
                configOptions: result['configOptions'],
              }
            }
          }
        } catch (error) {
          if (
            !(error instanceof AcpRequestError) ||
            isPreservedSessionConfigError(error) ||
            !isSessionConfigRejection(error)
          ) {
            throw error
          }
          throw modelInvalidError(wantedModel)
        }
        if (settled || cancelled) {
          return
        }
      }

      if (config.effort !== undefined) {
        if (settled || cancelled) {
          return
        }
        const wantedEffort = config.effort
        const effortOption = parseAcpConfigOptions(sessionResult).find(
          (option) =>
            option.category === 'thought_level' ||
            option.id === 'thought_level' ||
            option.id === 'reasoning_effort' ||
            option.id === 'effort',
        )
        if (effortOption === undefined) {
          throw optionUnsupportedError(wantedEffort, 'missing')
        }
        let value = wantedEffort
        if (effortOption.advertised.length > 0) {
          const lowered = wantedEffort.toLowerCase()
          const match = effortOption.advertised.find(
            (option) =>
              option.value.toLowerCase() === lowered ||
              (option.id !== undefined && option.id.toLowerCase() === lowered),
          )
          if (match === undefined) {
            throw optionUnsupportedError(wantedEffort, 'invalid')
          }
          value = match.value
        }
        try {
          const result = asRecord(
            await conn.request('session/set_config_option', {
              sessionId: activeSessionId,
              configId: effortOption.id,
              value,
            }),
          )
          if (result !== null && Array.isArray(result['configOptions'])) {
            sessionResult = {
              ...(sessionResult ?? {}),
              configOptions: result['configOptions'],
            }
          }
        } catch (error) {
          if (
            !(error instanceof AcpRequestError) ||
            isPreservedSessionConfigError(error) ||
            !isSessionConfigRejection(error)
          ) {
            throw error
          }
          throw optionUnsupportedError(wantedEffort, 'rejected')
        }
      }
      conn.sessionResult = sessionResult
      conn.antigravitySession = antigravitySession
    }

    const turn: ConnectionTurn = {
      onUpdate: handleSessionUpdate,
      onPermissionRequest: handlePermissionRequest,
      onProcessError: (error) => {
        fail(
          'ACP_SPAWN_ERROR',
          `Failed to start "${config.command}": ${error.message}`,
        )
      },
      onProcessClose: (code) => {
        if (!settled && !cancelled) {
          fail(
            `ACP_EXIT_${String(code)}`,
            `ACP process exited with code ${String(code)}. ${conn.stderr}`.trim(),
          )
        }
        rejectAllHeldApprovals()
      },
    }
    conn.attachTurn(turn)

    const runProtocol = async (): Promise<void> => {
      try {
        if (!reused) {
          const initResult = asRecord(
            await conn.request(
              'initialize',
              {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: {
                  name: 'any-agent-to-alexa',
                  version: PACKAGE_VERSION,
                },
              },
              config.initTimeoutMs,
            ),
          )
          const initAgentInfo = asRecord(initResult?.['agentInfo'])
          if (initAgentInfo?.['name'] === 'Antigravity ACP Server') {
            antigravitySession = true
          }
          const capabilities = asRecord(initResult?.['agentCapabilities'])
          const sessionCapabilities = asRecord(
            capabilities?.['sessionCapabilities'],
          )

          const createSession = async (): Promise<string> => {
            const created = asRecord(
              await conn.request('session/new', {
                cwd: absoluteCwd,
                mcpServers: config.mcpServers,
              }),
            )
            const createdId = created?.['sessionId'] ?? created?.['session_id']
            if (typeof createdId !== 'string' || createdId === '') {
              throw new DriverError(
                'ACP_SESSION_ID_MISSING',
                'ACP session/new response did not include a sessionId',
              )
            }
            sessionResult = created
            conn.sessionResult = created
            conn.sessionId = createdId
            sessionGeneration = this.pool.generationForSession(createdId)
            emitOnce({ type: 'session_bound', externalSessionId: createdId })
            return createdId
          }

          if (
            input.externalSessionId !== undefined &&
            hasAcpCapability(sessionCapabilities?.['resume'])
          ) {
            try {
              const resumed = asRecord(
                await conn.request('session/resume', {
                  sessionId: input.externalSessionId,
                  cwd: absoluteCwd,
                }),
              )
              sessionId = input.externalSessionId
              if (sessionGeneration === undefined) {
                sessionGeneration = this.pool.generationForSession(
                  input.externalSessionId,
                )
              }
              sessionResult = resumed
            } catch (error) {
              if (!isRecoverableAcpSessionError(error)) {
                throw error
              }
            }
          } else if (
            input.externalSessionId !== undefined &&
            capabilities?.['loadSession'] === true
          ) {
            try {
              const loaded = asRecord(
                await conn.request('session/load', {
                  sessionId: input.externalSessionId,
                  cwd: absoluteCwd,
                  mcpServers: config.mcpServers,
                }),
              )
              sessionId = input.externalSessionId
              if (sessionGeneration === undefined) {
                sessionGeneration = this.pool.generationForSession(
                  input.externalSessionId,
                )
              }
              sessionResult = loaded
            } catch (error) {
              // OpenCode 2.x refuses to load a session from another folder with
              // -32602 + { sessionId, cwd }. That session is not resumable here;
              // continue with a fresh session instead of failing the turn.
              if (
                !isSessionInOtherFolder(
                  error,
                  input.externalSessionId,
                  absoluteCwd,
                )
              ) {
                throw error
              }
            }
          }

          if (sessionId === undefined) {
            sessionId = await createSession()
          }

          if (settled || cancelled || sessionId === undefined) {
            return
          }
          conn.sessionId = sessionId

          await applySessionConfiguration()

          if (settled || cancelled) {
            return
          }
        }

        if (sessionId === undefined || sessionId === '') {
          throw new DriverError(
            'ACP_SESSION_ID_MISSING',
            'ACP session is not available for session/prompt',
          )
        }

        // Open a clean turn right before the prompt: any history replayed by
        // `session/load` has already been ignored, and prompt notifications may
        // arrive before the `session/prompt` response.
        accumulatedText = ''
        promptStarted = true

        const promptResult = asRecord(
          await conn.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: input.prompt }],
          }),
        )
        const stopReason =
          typeof promptResult?.['stopReason'] === 'string'
            ? promptResult['stopReason']
            : 'end_turn'

        if (settled || cancelled) {
          return
        }

        if (stopReason === 'rate_limit') {
          emitOnce({
            type: 'error',
            code: 'OPENCODE_PROVIDER_LIMIT',
            message:
              'OpenCode reached a provider rate limit. Retry later and check your plan or provider credits.',
            recoverable: true,
          })
          settled = true
          return
        }
        if (stopReason === 'error') {
          const providerFailure = classifyOpenCodeProviderFailure(
            new Error(JSON.stringify(promptResult ?? {})),
          )
          if (providerFailure !== null) {
            emitOnce({
              type: 'error',
              code: providerFailure.code,
              message: providerFailure.message,
              recoverable: true,
            })
            settled = true
            return
          }
          if (antigravitySession) {
            const antigravityFailure =
              classifyAntigravityNotice(accumulatedText) ??
              classifyAntigravityRpcError({
                message: JSON.stringify(promptResult ?? {}),
              })
            if (antigravityFailure !== null) {
              emitOnce({
                type: 'error',
                code: antigravityFailure.code,
                message: antigravityFailure.message,
                recoverable: antigravityFailure.recoverable,
              })
              settled = true
              return
            }
          }
        }

        if (stopReason === 'cancelled') {
          emitOnce({
            type: 'error',
            code: 'ACP_CANCELLED',
            message: 'Turn cancelled',
            recoverable: true,
          })
          settled = true
        } else if (stopReason === 'end_turn') {
          const antigravityFailure = antigravitySession
            ? classifyAntigravityNotice(accumulatedText)
            : null
          if (antigravityFailure !== null) {
            emitOnce({
              type: 'error',
              code: antigravityFailure.code,
              message: antigravityFailure.message,
              recoverable: antigravityFailure.recoverable,
            })
            settled = true
          } else if (isHermesNoProvider(accumulatedText)) {
            emitOnce({
              type: 'error',
              code: 'HERMES_NO_PROVIDER',
              message: HERMES_NO_PROVIDER_MESSAGE,
              recoverable: true,
            })
            settled = true
          } else {
            completeTurn(accumulatedText)
          }
        } else {
          completeTurn(
            accumulatedText !== '' ? accumulatedText : `Stopped: ${stopReason}`,
          )
        }
      } catch (error) {
        if (!settled && !cancelled) {
          const providerFailure = classifyOpenCodeProviderFailure(error)
          const errorMessage =
            error instanceof Error ? error.message : String(error)
          let antigravityFailure: {
            code: string
            message: string
            recoverable: boolean
          } | null = null
          if (
            error instanceof DriverError &&
            (error.code === 'ACP_MODEL_INVALID' ||
              error.code === 'ACP_OPTION_UNSUPPORTED' ||
              (antigravitySession && error.code.startsWith('ANTIGRAVITY_')))
          ) {
            antigravityFailure = {
              code: error.code,
              message: error.message,
              recoverable: true,
            }
          } else if (antigravitySession) {
            antigravityFailure = classifyAntigravityRpcError({
              ...(error instanceof AcpRequestError
                ? { rpcCode: error.rpcCode, data: error.data }
                : {}),
              message: errorMessage,
            })
          }
          if (providerFailure !== null) {
            emitOnce({
              type: 'error',
              code: providerFailure.code,
              message: providerFailure.message,
              recoverable: true,
            })
            settled = true
          } else if (antigravityFailure !== null) {
            emitOnce({
              type: 'error',
              code: antigravityFailure.code,
              message: antigravityFailure.message,
              recoverable: true,
            })
            settled = true
          } else if (isHermesNoProvider(errorMessage)) {
            emitOnce({
              type: 'error',
              code: 'HERMES_NO_PROVIDER',
              message: HERMES_NO_PROVIDER_MESSAGE,
              recoverable: true,
            })
            settled = true
          } else {
            fail(
              error instanceof DriverError ? error.code : 'ACP_PROTOCOL_ERROR',
              errorMessage,
            )
          }
        }
      } finally {
        conn.detachTurn(turn)
        turnClosed = true
        const canRelease =
          keepAliveMs > 0 &&
          cleanCompletion &&
          findUnresolvedExecuteStub() === undefined &&
          !cancelled &&
          sessionId !== undefined &&
          sessionId !== '' &&
          conn.isAlive() &&
          conn.pendingCount === 0 &&
          pendingApprovals.size === 0
        if (canRelease && sessionId !== undefined) {
          conn.sessionId = sessionId
          conn.sessionResult = sessionResult
          conn.antigravitySession = antigravitySession
          conn.setActive(false)
          const generation =
            sessionGeneration ?? this.pool.generationForSession(sessionId)
          this.pool.release(
            buildAcpPoolKey({ ...keyBase, sessionId }),
            conn,
            keepAliveMs,
            generation,
          )
        } else {
          await conn.terminate().catch(() => undefined)
        }
      }
    }

    void runProtocol()

    const handle: RunHandle = {
      cancel: async (): Promise<void> => {
        if (turnClosed) {
          return
        }
        if (cancelPromise !== null) {
          return cancelPromise
        }
        cancelled = true
        cancelPromise = (async () => {
          rejectAllHeldApprovals()
          if (sessionId !== undefined) {
            conn.write({
              jsonrpc: '2.0',
              method: 'session/cancel',
              params: { sessionId },
            })
          }
          if (conn.isAlive()) {
            await delay(1500)
          }
          if (conn.isAlive()) {
            await conn.terminate()
          }
          settled = true
        })()
        return cancelPromise
      },
      respondApproval: async (
        approvalId: string,
        approved: boolean,
      ): Promise<void> => {
        resolveHeldApproval(approvalId, approved)
      },
    }

    return handle
  }
}
