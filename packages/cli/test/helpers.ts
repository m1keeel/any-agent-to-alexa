import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach } from 'vitest'
import type {
  ConfirmPromptOptions,
  MultiSelectPromptOptions,
  PasswordPromptOptions,
  PromptAdapter,
  SelectPromptOptions,
  TextPromptOptions,
} from '../src/ui/clack.js'
import type { CliIo } from '../src/ui/output.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aata-cli-'))
  dirs.push(dir)
  return dir
}

export function stubSelect(
  value: string | null,
): <T extends string>(options: SelectPromptOptions<T>) => T | null {
  return <T extends string>(_options: SelectPromptOptions<T>): T | null =>
    value as T | null
}

export function captureIo(): {
  io: CliIo
  out: string[]
  err: string[]
} {
  const out: string[] = []
  const err: string[] = []
  return {
    io: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    },
    out,
    err,
  }
}

export interface ScriptedPromptHandlers {
  text?: (options: TextPromptOptions) => string | null
  password?: (options: PasswordPromptOptions) => string | null
  confirm?: (options: ConfirmPromptOptions) => boolean | null
  select?: <T extends string>(options: SelectPromptOptions<T>) => T | null
  multiselect?: <T extends string>(
    options: MultiSelectPromptOptions<T>,
  ) => T[] | null
}

export interface ScriptedPrompt extends PromptAdapter {
  logs: string[]
  notes: string[]
}

export function scriptedPrompt(
  handlers: ScriptedPromptHandlers,
): ScriptedPrompt {
  const logs: string[] = []
  const notes: string[] = []
  return {
    logs,
    notes,
    intro: () => undefined,
    outro: () => undefined,
    note: (message: string) => {
      notes.push(message)
    },
    log: {
      info: (message: string) => logs.push(`info:${message}`),
      success: (message: string) => logs.push(`success:${message}`),
      warn: (message: string) => logs.push(`warn:${message}`),
      error: (message: string) => logs.push(`error:${message}`),
      message: (message: string) => logs.push(`message:${message}`),
    },
    text: async (options) => handlers.text?.(options) ?? null,
    password: async (options) => handlers.password?.(options) ?? null,
    confirm: async (options) => handlers.confirm?.(options) ?? null,
    select: async <T extends string>(options: SelectPromptOptions<T>) =>
      handlers.select?.(options) ?? null,
    multiselect: async <T extends string>(
      options: MultiSelectPromptOptions<T>,
    ) => handlers.multiselect?.(options) ?? null,
  }
}

export interface ConfigOverrides {
  applicationId?: string
  allowedUserIds?: string[]
  defaultLocale?: string
  enabledLocales?: string[]
  invocationNames?: Record<string, string>
  endpointUrl?: string
  sslCertificateType?: string
  publishing?: Record<string, unknown>
  securityMode?: string
  pin?: string
  driver?: 'generic-cli' | 'http-agent'
  driverConfig?: Record<string, unknown>
  serverPort?: number
  localPort?: number
  workspaces?: Record<string, unknown>
  defaultWorkspaceId?: string
  outboundAlexa?: Record<string, unknown>
  notifications?: Record<string, unknown>
}

export function writeCliConfig(
  dir: string,
  overrides: ConfigOverrides = {},
): string {
  const config = {
    version: 1,
    server: { host: '127.0.0.1', port: overrides.serverPort ?? 3456 },
    localApi: {
      enabled: true,
      host: '127.0.0.1',
      port: overrides.localPort ?? 3457,
    },
    alexa: {
      applicationId: overrides.applicationId ?? 'amzn1.ask.skill.test',
      allowedUserIds: overrides.allowedUserIds ?? ['amzn1.ask.account.test'],
      defaultLocale: overrides.defaultLocale ?? 'en-US',
      ...(overrides.enabledLocales !== undefined
        ? { enabledLocales: overrides.enabledLocales }
        : {}),
      ...(overrides.invocationNames !== undefined
        ? { invocationNames: overrides.invocationNames }
        : {}),
      ...(overrides.endpointUrl !== undefined
        ? { endpointUrl: overrides.endpointUrl }
        : {}),
      ...(overrides.sslCertificateType !== undefined
        ? { sslCertificateType: overrides.sslCertificateType }
        : {}),
      ...(overrides.publishing !== undefined
        ? { publishing: overrides.publishing }
        : {}),
    },
    ...(overrides.outboundAlexa !== undefined
      ? { outbound: { alexa: overrides.outboundAlexa } }
      : {}),
    ...(overrides.notifications !== undefined
      ? { notifications: overrides.notifications }
      : {}),
    storage: { dbPath: join(dir, 'bridge.db') },
    defaults: {
      agentId: 'claude',
      securityMode: overrides.securityMode ?? 'read-only',
      ...(overrides.defaultWorkspaceId !== undefined
        ? { workspaceId: overrides.defaultWorkspaceId }
        : {}),
    },
    agents: {
      claude: {
        driver: overrides.driver ?? 'generic-cli',
        displayName: 'Claude',
        aliases: ['claude'],
        enabled: true,
        driverConfig: overrides.driverConfig ?? {
          command: process.execPath,
          argsTemplate: ['-e', 'console.log(process.argv[1])', '{{prompt}}'],
        },
      },
    },
    workspaces: overrides.workspaces ?? {},
  }
  const path = join(dir, 'config.json')
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
  return path
}

export function readConfig(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

export async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}
