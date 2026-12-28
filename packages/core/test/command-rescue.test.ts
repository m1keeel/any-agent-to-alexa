import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  VoiceFormatter,
  classifyRescuedCommand,
  formatterText,
  getRegisteredLocales,
  registerVoiceLocale,
  unregisterVoiceLocale,
  type AgentDriver,
  type JobRecord,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const BUILTIN_LOCALE_TAGS = new Set(['en', 'es'])
const stores: SqliteStore[] = []
const managers: JobManager[] = []

afterEach(async () => {
  try {
    for (const manager of managers.splice(0)) {
      await manager.shutdown()
    }
    for (const store of stores.splice(0)) {
      store.close()
    }
  } finally {
    for (const locale of getRegisteredLocales()) {
      if (!BUILTIN_LOCALE_TAGS.has(locale)) {
        unregisterVoiceLocale(locale)
      }
    }
  }
})

function setup(options: { withWorkspaces?: boolean } = {}): {
  config: ReturnType<typeof makeConfig>
  store: SqliteStore
  resolver: AgentWorkspaceResolver
} {
  const config = makeConfig((input) => {
    input['agents'] = {
      claude: {
        driver: 'claude-code',
        displayName: 'Claude Code',
        aliases: ['claude'],
        enabled: true,
        driverConfig: {},
      },
      antigravity: {
        driver: 'antigravity',
        displayName: 'Antigravity',
        aliases: ['agy'],
        enabled: true,
        driverConfig: {},
      },
      disabled: {
        driver: 'generic-cli',
        displayName: 'Disabled',
        aliases: ['disabled'],
        enabled: false,
        driverConfig: {},
      },
    }
    if (options.withWorkspaces !== false) {
      input['workspaces'] = {
        backend: {
          path: '/tmp/backend',
          displayName: 'Backend API',
          aliases: ['backend'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        lab: {
          path: '/tmp/lab',
          displayName: 'Voice Lab',
          aliases: ['lab', 'laboratorio'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
      }
    }
  })
  const store = new SqliteStore(':memory:')
  stores.push(store)
  return {
    config,
    store,
    resolver: new AgentWorkspaceResolver(config, store),
  }
}

function classify(
  query: string,
  locale: string,
  resolver: AgentWorkspaceResolver,
  hasActiveJob = false,
) {
  return classifyRescuedCommand({
    query,
    locale,
    userId: 'u1',
    resolver,
    hasActiveJob,
  })
}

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
      resumeSession: false,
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

function activeJobRecord(userId: string): JobRecord {
  const now = new Date().toISOString()
  return {
    id: 'active-job',
    userId,
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
    deviceId: null,
    locale: 'en-US',
    prompt: 'check the tests',
    securityMode: 'read-only',
    status: 'running',
    progressSummary: null,
    lastToolName: null,
    toolCallCount: 0,
    rawResult: null,
    spokenResult: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  }
}

describe('classifyRescuedCommand', () => {
  it('rescues status, result, cancel and new conversation phrases', () => {
    const { resolver } = setup()

    expect(classify('how is it going', 'en-US', resolver)).toEqual({
      kind: 'status',
    })
    expect(classify('qué respondió', 'es-ES', resolver)).toEqual({
      kind: 'result',
    })
    expect(classify('cancela la tarea', 'es-ES', resolver)).toEqual({
      kind: 'cancel_job',
    })
    expect(classify('new conversation', 'en-US', resolver)).toEqual({
      kind: 'new_conversation',
    })
  })

  it('strips up to two leading wrapper phrases before matching', () => {
    const { resolver } = setup()

    expect(
      classify('please can you what is the status', 'en-US', resolver),
    ).toEqual({ kind: 'status' })
    expect(classify('oye puedes dime el resultado', 'es-ES', resolver)).toEqual(
      { kind: 'result' },
    )
  })

  it('accepts conservative fuzzy short phrases but not long prompts', () => {
    const { resolver } = setup()

    expect(classify('como va la tare', 'es-ES', resolver)).toEqual({
      kind: 'status',
    })
    expect(
      classify(
        'status of the long running build that we started earlier today please',
        'en-US',
        resolver,
      ),
    ).toBeNull()
  })

  it('only rescues bare cancel when a job is active', () => {
    const { resolver } = setup()

    expect(classify('cancel', 'en-US', resolver, false)).toBeNull()
    expect(classify('cancel', 'en-US', resolver, true)).toEqual({
      kind: 'cancel_job',
    })
    expect(classify('cancel the task', 'en-US', resolver, false)).toEqual({
      kind: 'cancel_job',
    })
  })

  it('rescues two-step and target switch commands', () => {
    const { resolver, store } = setup()

    expect(classify('switch agent', 'en-US', resolver)).toEqual({
      kind: 'start_switch',
      targetKind: 'agent',
    })
    expect(classify('cambia de proyecto', 'es-ES', resolver)).toEqual({
      kind: 'start_switch',
      targetKind: 'workspace',
    })
    expect(classify('switch', 'en-US', resolver)).toEqual({
      kind: 'start_switch',
      targetKind: 'any',
    })
    expect(classify('cambia de', 'es-ES', resolver)).toEqual({
      kind: 'start_switch',
      targetKind: 'any',
    })

    expect(classify('cambia a la gente agy', 'es-ES', resolver)).toEqual({
      kind: 'switch_target',
      targetKind: 'agent',
      targetHint: 'la gente agy',
      resolved: {
        agentId: 'antigravity',
        agentDisplayName: 'Antigravity',
      },
    })
    expect(store.getUserContext('u1')).toBeNull()

    expect(
      classify('cambia al proyecto inexistente', 'es-ES', resolver),
    ).toEqual({
      kind: 'switch_target',
      targetKind: 'workspace',
      targetHint: 'proyecto inexistente',
    })
    expect(classify('switch to nonexistent', 'en-US', resolver)).toBeNull()
  })

  it('uses resolution hintKind when a compound switch target fails', () => {
    const { resolver } = setup()

    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'agente claude y al proyecto inexistente',
      }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
      hintKind: 'workspace',
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'proyecto backend y al agente inexistente',
      }),
    ).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'agent',
    })

    expect(
      classify(
        'cambia al agente claude y al proyecto inexistente',
        'es-ES',
        resolver,
      ),
    ).toEqual({
      kind: 'switch_target',
      targetKind: 'workspace',
      targetHint: 'agente claude y al proyecto inexistente',
    })
    expect(
      classify(
        'cambia al proyecto backend y al agente inexistente',
        'es-ES',
        resolver,
      ),
    ).toEqual({
      kind: 'switch_target',
      targetKind: 'agent',
      targetHint: 'proyecto backend y al agente inexistente',
    })
  })

  it('falls back to the leading switch keyword when hintKind is unavailable', () => {
    const { resolver } = setup()
    const withoutHintKind = {
      enabledAgentEntities: () => resolver.enabledAgentEntities(),
      workspaceEntities: () => resolver.workspaceEntities(),
      resolve: (input: Parameters<AgentWorkspaceResolver['resolve']>[0]) => {
        const result = resolver.resolve(input)
        if (!result.ok && input.targetHint !== undefined) {
          return { ok: false as const, errorCode: result.errorCode }
        }
        return result
      },
    }

    expect(
      classifyRescuedCommand({
        query: 'cambia al agente claude y al proyecto inexistente',
        locale: 'es-ES',
        userId: 'u1',
        resolver: withoutHintKind,
        hasActiveJob: false,
      }),
    ).toEqual({
      kind: 'switch_target',
      targetKind: 'agent',
      targetHint: 'agente claude y al proyecto inexistente',
    })
  })

  it('never intercepts normal coding prompts or PIN utterances', () => {
    const { resolver } = setup()

    expect(
      classify('cambia el botón azul por verde', 'es-ES', resolver),
    ).toBeNull()
    expect(
      classify('change the return type to string', 'en-US', resolver),
    ).toBeNull()
    expect(
      classify('cancel the timer in pool.ts', 'en-US', resolver),
    ).toBeNull()
    expect(
      classify('please confirm with pin 1234', 'en-US', resolver),
    ).toBeNull()
    expect(
      classify('confirmo con pin uno dos tres cuatro', 'es-ES', resolver),
    ).toBeNull()
  })

  it('enables fuzzy keyword matching and rescue for a registered third locale', () => {
    const { resolver } = setup()
    registerVoiceLocale('fr', {
      routing: {
        switchVerbs: ['passe au', 'bascule vers'],
        commandLeadingWrappers: ['sil te plait'],
        statusPhrases: ['ou en est la tache'],
        resultPhrases: ['le resultat'],
        cancelPhrases: ['annule la tache'],
        newConversationPhrases: ['nouvelle conversation'],
        agentKeywords: ['agent'],
        workspaceKeywords: ['projet'],
        targetFillers: ['le', 'la', 'au'],
      },
    })

    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'fr-FR',
        targetHint: 'projett lab',
      }),
    ).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'lab',
      usedWorkspaceDefaultAgent: true,
    })
    expect(
      classify('sil te plait ou en est la tache', 'fr-FR', resolver),
    ).toEqual({
      kind: 'status',
    })
    expect(classify('passe au projett lab', 'fr-FR', resolver)).toEqual({
      kind: 'switch_target',
      targetKind: 'workspace',
      targetHint: 'projett lab',
      resolved: {
        agentId: 'claude',
        agentDisplayName: 'Claude Code',
        workspaceId: 'lab',
        workspaceDisplayName: 'Voice Lab',
      },
    })
  })
})

describe('JobManager Track 1 gateway extensions', () => {
  it('lists enabled agents, configured workspaces and active context', async () => {
    const { config, store } = setup()
    const manager = new JobManager({
      config,
      store,
      resolver: new AgentWorkspaceResolver(config, store),
      registry: {
        getDriver: () =>
          fakeDriver(async (_input, emit) => {
            emit({ type: 'completed', rawText: 'done' })
            return { cancel: async () => undefined }
          }),
      },
    })
    managers.push(manager)
    store.upsertUserContext('u1', {
      activeAgentId: 'antigravity',
      activeWorkspaceId: 'backend',
    })

    expect(await manager.listSwitchOptions('u1')).toEqual({
      activeAgentId: 'antigravity',
      activeWorkspaceId: 'backend',
      agents: [
        { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
        {
          id: 'antigravity',
          displayName: 'Antigravity',
          aliases: ['agy'],
        },
      ],
      workspaces: [
        {
          id: 'backend',
          displayName: 'Backend API',
          aliases: ['backend'],
        },
        {
          id: 'lab',
          displayName: 'Voice Lab',
          aliases: ['lab', 'laboratorio'],
        },
      ],
    })
  })

  it('classifies ask commands using active job state without persisting context', async () => {
    const { config, store } = setup()
    const manager = new JobManager({
      config,
      store,
      resolver: new AgentWorkspaceResolver(config, store),
      registry: {
        getDriver: () =>
          fakeDriver(async (_input, emit) => {
            emit({ type: 'completed', rawText: 'done' })
            return { cancel: async () => undefined }
          }),
      },
    })
    managers.push(manager)

    expect(
      await manager.classifyAskCommand({
        userId: 'u1',
        locale: 'en-US',
        query: 'cancel',
      }),
    ).toBeNull()

    store.insertJob(activeJobRecord('u1'))
    expect(
      await manager.classifyAskCommand({
        userId: 'u1',
        locale: 'en-US',
        query: 'cancel',
      }),
    ).toEqual({ kind: 'cancel_job' })

    expect(
      await manager.classifyAskCommand({
        userId: 'u1',
        locale: 'es-ES',
        query: 'cambia a la gente agy',
      }),
    ).toEqual({
      kind: 'switch_target',
      targetKind: 'agent',
      targetHint: 'la gente agy',
      resolved: {
        agentId: 'antigravity',
        agentDisplayName: 'Antigravity',
      },
    })
    expect(store.getUserContext('u1')).toBeNull()
  })
})

describe('VoiceFormatter read-only guidance', () => {
  it('appends localized guidance only for read-only prompts', () => {
    const formatter = new VoiceFormatter()
    const enReadOnly = formatter.buildPrompt(
      'check the tests',
      'en-US',
      'live',
      'read-only',
    )
    expect(enReadOnly).toContain(formatterText('en-US', 'readOnlyGuidance'))
    expect(enReadOnly).toContain('check the tests')
    const esReadOnly = formatter.buildPrompt(
      'revisa los tests',
      'es-ES',
      'guided',
      'read-only',
    )
    expect(esReadOnly).toContain(formatterText('es-ES', 'readOnlyGuidance'))
    for (const mode of ['auto', 'confirm-write', undefined] as const) {
      expect(
        formatter.buildPrompt('check the tests', 'en-US', 'live', mode),
      ).not.toContain(formatterText('en-US', 'readOnlyGuidance'))
    }
    expect(formatter.buildPrompt('check the tests', 'en-US')).toBe(
      `${formatterText('en-US', 'promptInstruction')}\n\ncheck the tests`,
    )
  })
})
