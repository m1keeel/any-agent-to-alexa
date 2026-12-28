import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  message,
  type AgentDriver,
  type BridgeConfig,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

afterEach(async () => {
  try {
    for (const manager of managers.splice(0)) {
      await manager.shutdown()
    }
    for (const store of stores.splice(0)) {
      store.close()
    }
  } finally {
    vi.useRealTimers()
  }
})

beforeEach(() => {
  vi.useFakeTimers()
})

function fakeDriver(
  start: (
    input: RunInput,
    emit: (event: NormalizedEvent) => void,
  ) => Promise<RunHandle>,
): AgentDriver {
  return {
    kind: 'generic-cli',
    capabilities: {
      streaming: true,
      resumeSession: true,
      cancel: true,
      readOnlyFlag: false,
      approvalGate: false,
    },
    async healthcheck() {
      return { ok: true }
    },
    startRun(input, _config, emit) {
      return start(input, emit)
    },
  }
}

function setup(options: {
  driver: AgentDriver
  syncBudgetMs?: number
  configure?: (input: Record<string, unknown>) => void
  registryExtra?: {
    disposeSession?: (externalSessionId: string) => Promise<void>
    shutdown?: () => Promise<void>
  }
}): { manager: JobManager; store: SqliteStore; config: BridgeConfig } {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: 'read-only',
      jobTimeoutMs: 60_000,
    }
    options.configure?.(input)
  })
  const store = new SqliteStore(':memory:')
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: {
      getDriver: () => options.driver,
      ...(options.registryExtra?.disposeSession !== undefined
        ? { disposeSession: options.registryExtra.disposeSession }
        : {}),
      ...(options.registryExtra?.shutdown !== undefined
        ? { shutdown: options.registryExtra.shutdown }
        : {}),
    },
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config }
}

describe('sticky active agent and prompt optimization', () => {
  it('appends localized read-only guidance only to initial read-only prompts', async () => {
    const prompts: string[] = []
    let runs = 0
    const driver = fakeDriver(async (input, emit) => {
      runs += 1
      prompts.push(input.prompt)
      emit({ type: 'session_bound', externalSessionId: `session-${runs}` })
      emit({ type: 'completed', rawText: 'done' })
      return { cancel: async () => undefined }
    })
    const { manager } = setup({ driver })

    await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    expect(prompts[0]).toContain('This workspace is read-only.')
    expect(prompts[0]).toContain('read, glob, grep, list')

    await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'and now?',
    })
    expect(prompts[1]).not.toContain('This workspace is read-only.')

    await manager.ask({
      userId: 'u2',
      locale: 'es-ES',
      query: 'revisa los tests',
    })
    expect(prompts[2]).toContain('Este espacio de trabajo es de solo lectura.')
  })

  it('omits read-only guidance when the resolved security mode is writable', async () => {
    const prompts: string[] = []
    const driver = fakeDriver(async (input, emit) => {
      prompts.push(input.prompt)
      emit({ type: 'completed', rawText: 'done' })
      return { cancel: async () => undefined }
    })
    const { manager } = setup({
      driver,
      configure: (input) => {
        const agents = input['agents'] as Record<
          string,
          Record<string, unknown>
        >
        if (agents['claude'] !== undefined) {
          agents['claude']['securityMode'] = 'auto'
        }
      },
    })

    await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    expect(prompts[0]).toContain('live spoken phone call')
    expect(prompts[0]).not.toContain('This workspace is read-only.')
  })

  it('keeps the active agent and sends clean prompts on resumed sessions', async () => {
    const prompts: string[] = []
    const seenSessions: Array<string | undefined> = []
    let runs = 0
    const driver = fakeDriver(async (input, emit) => {
      runs += 1
      prompts.push(input.prompt)
      seenSessions.push(input.externalSessionId)
      emit({ type: 'session_bound', externalSessionId: `session-${runs}` })
      emit({ type: 'completed', rawText: `answer ${runs}` })
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({ driver })

    const first = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    expect(first.outcome).toBe('completed')
    expect(prompts[0]).toContain('live spoken phone call')
    expect(prompts[0]).toContain('check the tests')
    expect(store.getUserContext('u1')?.activeAgentId).toBe('claude')

    const second = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'and now?',
    })
    expect(second.outcome).toBe('completed')
    expect(seenSessions).toEqual([undefined, 'session-1'])
    expect(prompts[1]).toBe('and now?')
    expect(store.getUserContext('u1')?.activeAgentId).toBe('claude')
  })

  it('uses the guided prompt instruction when dialogStyle is guided', async () => {
    let prompt = ''
    const driver = fakeDriver(async (input, emit) => {
      prompt = input.prompt
      emit({ type: 'completed', rawText: 'ok' })
      return { cancel: async () => undefined }
    })
    const { manager } = setup({
      driver,
      configure: (input) => {
        input['voice'] = { dialogStyle: 'guided' }
      },
    })
    await manager.ask({ userId: 'u1', locale: 'en-US', query: 'hello' })
    expect(prompt).toContain('read aloud')
    expect(prompt).not.toContain('live spoken phone call')
  })

  it('parses agent hints using the requested locale', () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager } = setup({
      driver,
      configure: (input) => {
        input['agents'] = {
          claude: {
            driver: 'claude-code',
            displayName: 'Claude Code',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {},
          },
        }
      },
    })
    expect(
      manager.parseAgentPrompt('a Claude que revise los tests', 'es-ES'),
    ).toEqual({ agentHint: 'claude', prompt: 'revise los tests' })
    expect(
      manager.parseAgentPrompt('the "Claude" what is the status', 'en-US'),
    ).toEqual({ agentHint: 'claude', prompt: 'what is the status' })
  })
})

describe('SwitchContextIntent existing session check', () => {
  function agentsInput(input: Record<string, unknown>): void {
    input['agents'] = {
      claude: {
        driver: 'claude-code',
        displayName: 'Claude Code',
        aliases: ['claude'],
        enabled: true,
        driverConfig: {},
      },
      opencode: {
        driver: 'opencode',
        displayName: 'OpenCode',
        aliases: ['open code'],
        enabled: true,
        driverConfig: {},
      },
    }
  }

  it('enters directly when the target has no stored session', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      configure: agentsInput,
    })
    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'opencode',
    })
    expect(result.ok).toBe(true)
    expect(result.agentId).toBe('opencode')
    expect(result.hasExistingSession).toBe(false)
    expect(result.speechText).toBe(
      message('en-US', 'contextSwitchedLive', {
        agent: 'OpenCode',
      }),
    )
    expect(store.getUserContext('u1')?.activeAgentId).toBe('opencode')
  })

  it('asks whether to start a new session when one exists', async () => {
    const disposed: string[] = []
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      configure: agentsInput,
      registryExtra: {
        disposeSession: async (id) => {
          disposed.push(id)
        },
      },
    })
    store.upsertSession('u1', 'opencode', '', 'open-session')
    store.upsertSession('u1', 'claude', '', 'claude-session')

    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'opencode',
    })
    expect(result.hasExistingSession).toBe(true)
    expect(result.speechText).toBe(
      message('en-US', 'contextSwitchedAskNewSession', {
        agent: 'OpenCode',
      }),
    )

    await expect(manager.clearAgentSession('u1', 'opencode')).resolves.toEqual({
      cleared: true,
    })
    expect(disposed).toEqual(['open-session'])
    expect(store.getSession('u1', 'opencode', '')).toBeNull()
    expect(store.getSession('u1', 'claude', '')).toBe('claude-session')
    await expect(
      manager.clearAgentSession('u1', 'opencode', null),
    ).resolves.toEqual({ cleared: false })
  })

  it('treats expired sessions as absent and disposes them', async () => {
    const disposed: string[] = []
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        agentsInput(input)
        input['sessions'] = { resetOnLaunch: false, ttlMs: 1000 }
      },
      registryExtra: {
        disposeSession: async (id) => {
          disposed.push(id)
        },
      },
    })
    store.upsertSession('u1', 'opencode', '', 'old-session')
    await vi.advanceTimersByTimeAsync(5000)
    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'opencode',
    })
    expect(result.hasExistingSession).toBe(false)
    expect(disposed).toEqual(['old-session'])
    expect(store.getSession('u1', 'opencode', '')).toBeNull()
  })

  it('checks for an existing session without refreshing its TTL', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        agentsInput(input)
        input['sessions'] = { resetOnLaunch: false, ttlMs: 10_000 }
      },
    })
    store.upsertSession('u1', 'opencode', '', 'open-session')
    const before = store.getSessionRecord('u1', 'opencode', '')?.updatedAt
    expect(before).toBeDefined()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'opencode',
    })
    expect(result.hasExistingSession).toBe(true)
    expect(store.getSessionRecord('u1', 'opencode', '')?.updatedAt).toBe(before)
  })

  it('resolves active context for read-only launch greetings', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        agentsInput(input)
        input['workspaces'] = {
          backend: {
            path: '/tmp/backend',
            displayName: 'Backend',
            aliases: ['backend'],
            defaultAgentId: 'opencode',
            securityModeOverrides: {},
          },
        }
      },
    })
    expect(await manager.getActiveContext('u1')).toEqual({
      agentId: 'claude',
      agentDisplayName: 'Claude Code',
    })
    store.upsertUserContext('u1', {
      activeAgentId: 'opencode',
      activeWorkspaceId: 'backend',
    })
    expect(await manager.getActiveContext('u1')).toEqual({
      agentId: 'opencode',
      agentDisplayName: 'OpenCode',
      workspaceId: 'backend',
      workspaceDisplayName: 'Backend',
    })
  })
})
