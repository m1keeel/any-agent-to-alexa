import type { ConfigAction } from '../config/transaction.js'
import { redactSecrets } from '../config/redact.js'

export type SetupStatus =
  | 'ready'
  | 'planned'
  | 'cancelled'
  | 'needs_confirmation'
  | 'needs_alexa_setup'
  | 'pairing_required'

export type ResultStatus = SetupStatus | 'updated' | 'error'

export interface CliErrorPayload {
  code: string
  message: string
}

export interface CommandResult {
  status: ResultStatus
  actions: Array<ConfigAction | string>
  changed: boolean
  configPath: string
  skillPackagePath?: string
  backupPaths?: string[]
  nextSteps?: string[]
  error?: CliErrorPayload
  /** Read-only command payload (lists, config show, etc.). Never contains secrets. */
  data?: unknown
}

export interface CliIo {
  out(line: string): void
  err(line: string): void
}

export function createCliIo(
  stdout: { write(chunk: string): unknown } = process.stdout,
  stderr: { write(chunk: string): unknown } = process.stderr,
): CliIo {
  return {
    out: (line: string) => {
      stdout.write(`${line}\n`)
    },
    err: (line: string) => {
      stderr.write(`${line}\n`)
    },
  }
}

export const defaultCliIo: CliIo = createCliIo()

export function writeJsonResult(io: CliIo, result: CommandResult): void {
  io.out(JSON.stringify(redactSecrets(result), null, 2))
}

export function writeHumanLines(io: CliIo, lines: readonly string[]): void {
  for (const line of lines) {
    io.out(line)
  }
}

export function formatTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string[] {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  )
  const render = (cells: readonly string[]): string => {
    const line = headers
      .map((_, column) => {
        const cell = cells[column] ?? ''
        if (column === headers.length - 1) {
          return cell
        }
        return cell.padEnd(widths[column] ?? 0)
      })
      .join('  ')
    return line.trimEnd()
  }
  return [render(headers), ...rows.map(render)]
}

export function writePlan(io: CliIo, lines: readonly string[]): void {
  for (const line of lines) {
    io.err(line)
  }
}

export function writeError(io: CliIo, result: CommandResult): void {
  const message = result.error?.message ?? 'Unknown error'
  const code = result.error?.code ?? 'ERROR'
  io.err(`Error (${code}): ${message}`)
}

export function exitCodeForStatus(
  status: ResultStatus,
  options: { nonInteractive: boolean },
): number {
  switch (status) {
    case 'ready':
    case 'planned':
    case 'cancelled':
    case 'updated':
      return 0
    case 'needs_confirmation':
      return 1
    case 'needs_alexa_setup':
    case 'pairing_required':
      return options.nonInteractive ? 1 : 0
    case 'error':
      return 1
  }
}

export function isInteractive(options: {
  yes?: boolean
  dryRun?: boolean
  json?: boolean
  stdin?: { isTTY?: boolean }
  stdout?: { isTTY?: boolean }
  stderr?: { isTTY?: boolean }
}): boolean {
  if (
    options.yes === true ||
    options.dryRun === true ||
    options.json === true
  ) {
    return false
  }
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  return stdin.isTTY === true && stdout.isTTY === true && stderr.isTTY === true
}

export function setupStatusExitCode(
  status: SetupStatus,
  interactive: boolean,
): number {
  if (status === 'needs_alexa_setup' || status === 'pairing_required') {
    return interactive ? 0 : 1
  }
  return exitCodeForStatus(status, { nonInteractive: !interactive })
}

export const RESTART_REMINDER =
  "Restart 'aata start' for the changes to take effect."

export const MANUAL_ALEXA_REMINDER = [
  'The local skill package was updated.',
  "Run 'aata skill deploy' to sync Amazon automatically via ask-cli.",
  'Manual fallback: in Alexa Developer Console, open the affected locale(s), paste',
  'the updated JSON in CUSTOM → Interaction Model → JSON Editor, then choose Save Model and Build Model.',
  RESTART_REMINDER,
]
