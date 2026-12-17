import { DRIVER_KINDS, type DriverKind } from '@any-agent-alexa/drivers'

export type AgentFieldKind = 'text' | 'secret' | 'boolean' | 'enum' | 'json'

export interface AgentPromptContext {
  detectedOpenCodeMajor?: number
}

export interface AgentInteractiveField {
  /** Dot path inside driverConfig (e.g. `auth.bearerToken`). */
  key: string
  label: string
  kind: AgentFieldKind
  defaultValue?: string
  required?: boolean
  options?: readonly string[]
  hint?: string
  when?: (
    config: Record<string, unknown>,
    context: AgentPromptContext,
  ) => boolean
}

export function needsOpenCodeHttp(
  config: Record<string, unknown>,
  context: AgentPromptContext = {},
): boolean {
  if (config['version'] === '2' || config['transport'] === 'acp') {
    return false
  }
  if (config['version'] === '1' || config['transport'] === 'http') {
    return true
  }
  return context.detectedOpenCodeMajor !== 2
}

export interface AgentTemplate {
  kind: DriverKind
  displayName: string
  defaultId: string
  defaultAliases: string[]
  defaultConfig: Record<string, unknown>
  fields: AgentInteractiveField[]
  detectionBinaries: string[]
  note?: string
}

export const AGENT_TEMPLATES: readonly AgentTemplate[] = [
  {
    kind: 'claude-code',
    displayName: 'Claude Code',
    defaultId: 'claude-code',
    defaultAliases: ['claude', 'claude code'],
    defaultConfig: {},
    detectionBinaries: ['claude'],
    fields: [
      {
        key: 'command',
        label: 'Claude Code executable',
        kind: 'text',
        defaultValue: 'claude',
      },
      {
        key: 'model',
        label: 'Optional Claude model',
        kind: 'text',
        hint: 'Leave blank to use the CLI default.',
      },
      {
        key: 'autoPermissionMode',
        label: 'Permission mode for auto/approved writes',
        kind: 'enum',
        defaultValue: 'bypassPermissions',
        options: ['bypassPermissions', 'acceptEdits', 'dontAsk'],
      },
    ],
  },
  {
    kind: 'opencode',
    displayName: 'OpenCode',
    defaultId: 'opencode',
    defaultAliases: ['open code', 'opencode'],
    defaultConfig: {
      opencodeBinary: 'opencode',
      version: 'auto',
      transport: 'auto',
    },
    detectionBinaries: ['opencode', 'opencode2'],
    fields: [
      {
        key: 'opencodeBinary',
        label: 'OpenCode executable',
        kind: 'text',
        defaultValue: 'opencode',
      },
      {
        key: 'version',
        label: 'OpenCode version preference',
        kind: 'enum',
        defaultValue: 'auto',
        options: ['auto', '1', '2'],
      },
      {
        key: 'transport',
        label: 'OpenCode transport preference',
        kind: 'enum',
        defaultValue: 'auto',
        options: ['auto', 'http', 'acp'],
      },
      {
        key: 'baseUrl',
        label: 'OpenCode 1.x HTTP base URL',
        kind: 'text',
        defaultValue: 'http://127.0.0.1:4096',
        when: (config, context) => needsOpenCodeHttp(config, context),
      },
      {
        key: 'auth.username',
        label: 'Optional OpenCode HTTP username',
        kind: 'text',
        when: (config, context) => needsOpenCodeHttp(config, context),
      },
      {
        key: 'auth.password',
        label: 'Optional OpenCode HTTP password',
        kind: 'secret',
        when: (config, context) => needsOpenCodeHttp(config, context),
      },
      {
        key: 'auth.bearerToken',
        label: 'Optional OpenCode HTTP bearer token',
        kind: 'secret',
        when: (config, context) => needsOpenCodeHttp(config, context),
      },
    ],
  },
  {
    kind: 'codex',
    displayName: 'Codex',
    defaultId: 'codex',
    defaultAliases: ['codex'],
    defaultConfig: { command: 'codex' },
    detectionBinaries: ['codex'],
    fields: [
      {
        key: 'command',
        label: 'Codex executable',
        kind: 'text',
        defaultValue: 'codex',
      },
      {
        key: 'model',
        label: 'Optional Codex model',
        kind: 'text',
      },
      {
        key: 'profile',
        label: 'Optional Codex profile',
        kind: 'text',
      },
      {
        key: 'writeSandbox',
        label: 'Codex sandbox for write-capable modes',
        kind: 'enum',
        defaultValue: 'workspace-write',
        options: ['workspace-write', 'danger-full-access'],
      },
    ],
  },
  {
    kind: 'hermes',
    displayName: 'Hermes',
    defaultId: 'hermes',
    defaultAliases: ['hermes'],
    defaultConfig: { hermesBinary: 'hermes', transport: 'acp' },
    detectionBinaries: ['hermes'],
    fields: [
      {
        key: 'hermesBinary',
        label: 'Hermes executable',
        kind: 'text',
        defaultValue: 'hermes',
      },
      {
        key: 'transport',
        label: 'Hermes transport',
        kind: 'enum',
        defaultValue: 'acp',
        options: ['acp', 'http'],
      },
      {
        key: 'profile',
        label: 'Optional Hermes profile',
        kind: 'text',
      },
      {
        key: 'http.baseUrl',
        label: 'Hermes HTTP base URL',
        kind: 'text',
        when: (config) => config['transport'] === 'http',
      },
    ],
  },
  {
    kind: 'antigravity',
    displayName: 'Antigravity',
    defaultId: 'antigravity',
    defaultAliases: ['antigravity', 'agy'],
    defaultConfig: { agyBinary: 'agy', sandbox: false },
    detectionBinaries: ['agy'],
    note: 'Requires Antigravity CLI (agy >= 1.5.5) signed in on this host (run "agy login" first).',
    fields: [
      {
        key: 'agyBinary',
        label: 'Antigravity executable',
        kind: 'text',
        defaultValue: 'agy',
      },
      {
        key: 'model',
        label: 'Optional Antigravity model',
        kind: 'text',
        hint: 'Leave blank to use the CLI default. Run "agy models" to list models.',
      },
      {
        key: 'effort',
        label: 'Optional Antigravity reasoning effort',
        kind: 'enum',
        options: ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        key: 'sandbox',
        label: 'Enable Antigravity terminal sandbox (--sandbox)',
        kind: 'boolean',
        defaultValue: 'false',
      },
    ],
  },
  {
    kind: 'http-agent',
    displayName: 'HTTP Agent',
    defaultId: 'http-agent',
    defaultAliases: ['http', 'openclaw', 'open claw'],
    defaultConfig: { baseUrl: 'http://127.0.0.1:8080', mode: 'webhook' },
    detectionBinaries: [],
    note: 'Point baseUrl at OpenClaw or your remote agent, and use a token environment variable when possible.',
    fields: [
      {
        key: 'baseUrl',
        label: 'Remote agent base URL',
        kind: 'text',
        required: true,
        defaultValue: 'http://127.0.0.1:8080',
      },
      {
        key: 'mode',
        label: 'HTTP protocol mode',
        kind: 'enum',
        defaultValue: 'webhook',
        options: ['webhook', 'runs', 'openai-chat'],
      },
      {
        key: 'bearerTokenEnv',
        label: 'Environment variable containing the bearer token',
        kind: 'text',
        defaultValue: '',
      },
      {
        key: 'model',
        label: 'Optional model name',
        kind: 'text',
      },
    ],
  },
  {
    kind: 'acp',
    displayName: 'ACP Agent',
    defaultId: 'acp',
    defaultAliases: ['acp'],
    defaultConfig: { command: 'claude-code-acp', args: [] },
    detectionBinaries: ['claude-code-acp'],
    note: 'Set command to your ACP-compatible binary.',
    fields: [
      {
        key: 'command',
        label: 'ACP executable',
        kind: 'text',
        required: true,
        defaultValue: 'claude-code-acp',
      },
      {
        key: 'args',
        label: 'ACP arguments as a JSON array',
        kind: 'json',
        defaultValue: '[]',
      },
      {
        key: 'mcpServers',
        label: 'ACP MCP servers as a JSON array',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    kind: 'generic-cli',
    displayName: 'Generic CLI',
    defaultId: 'generic-cli',
    defaultAliases: ['generic', 'cli'],
    defaultConfig: { command: 'echo', argsTemplate: ['{{prompt}}'] },
    detectionBinaries: [],
    note: 'Voice prompts are always passed as separate arguments; never interpolate them into a shell string.',
    fields: [
      {
        key: 'command',
        label: 'CLI executable',
        kind: 'text',
        required: true,
        defaultValue: 'echo',
      },
      {
        key: 'argsTemplate',
        label: 'Argument template as a JSON array containing {{prompt}}',
        kind: 'json',
        required: true,
        defaultValue: '["{{prompt}}"]',
      },
      {
        key: 'outputMode',
        label: 'Output mode',
        kind: 'enum',
        defaultValue: 'text',
        options: ['text', 'json'],
      },
    ],
  },
]

export function isAgentKind(value: string): value is DriverKind {
  return (DRIVER_KINDS as readonly string[]).includes(value)
}

export function agentTemplateFor(kind: DriverKind): AgentTemplate {
  const template = AGENT_TEMPLATES.find((entry) => entry.kind === kind)
  if (template === undefined) {
    throw new Error(`Unknown driver kind: ${kind}`)
  }
  return template
}

export function normalizeAliases(aliases: readonly string[]): string[] {
  const seen = new Set<string>()
  const output: string[] = []
  for (const alias of aliases) {
    const trimmed = alias.trim().replace(/\s+/gu, ' ')
    if (trimmed === '') {
      continue
    }
    const key = trimmed.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    output.push(trimmed)
  }
  return output
}

export function slugifyId(input: string): string {
  const normalized = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/[-.]+$/, '')
  return normalized === '' ? 'agent' : normalized
}

export function isValidId(input: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/.test(input)
}

export function setNestedValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  const segments = key.split('.')
  let current = target
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment]
    if (
      existing === null ||
      typeof existing !== 'object' ||
      Array.isArray(existing)
    ) {
      current[segment] = {}
    }
    current = current[segment] as Record<string, unknown>
  }
  const last = segments.at(-1)
  if (last !== undefined) {
    current[last] = value
  }
}

export function getNestedValue(
  target: Record<string, unknown>,
  key: string,
): unknown {
  let current: unknown = target
  for (const segment of key.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current)
    ) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}
