import { describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  SqliteStore,
  damerauLevenshtein,
  matchSpokenEntity,
  normalizeSpokenTerm,
  splitAtFuzzySeparator,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

function workspaceConfig(): ReturnType<typeof makeConfig> {
  return makeConfig((input) => {
    input['agents'] = {
      claude: {
        driver: 'claude-code',
        displayName: 'Claude Code',
        aliases: ['claude', 'claudito'],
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
      disabled: {
        driver: 'generic-cli',
        displayName: 'Disabled Agent',
        aliases: ['offline'],
        enabled: false,
        driverConfig: {},
      },
    }
    input['workspaces'] = {
      backend: {
        path: '/tmp/backend',
        displayName: 'Backend API',
        aliases: ['backend', 'api'],
        defaultAgentId: 'opencode',
        securityModeOverrides: {},
      },
      frontend: {
        path: '/tmp/frontend',
        displayName: 'Frontend',
        aliases: ['frontend', 'web'],
        securityModeOverrides: {},
      },
    }
  })
}

describe('normalizeSpokenTerm', () => {
  it('strips accents, punctuation and case', () => {
    expect(normalizeSpokenTerm('  Open-Code_Über!! ')).toBe('open code uber')
    expect(normalizeSpokenTerm('pregúntale')).toBe('preguntale')
  })
})

describe('damerauLevenshtein', () => {
  it('computes edit distance including transpositions', () => {
    expect(damerauLevenshtein('claude', 'claude')).toBe(0)
    expect(damerauLevenshtein('claude', 'claued')).toBe(1)
    expect(damerauLevenshtein('hermes', 'hermez')).toBe(1)
  })
})

describe('matchSpokenEntity', () => {
  const entities = [
    { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
    { id: 'opencode', displayName: 'OpenCode', aliases: [] },
  ]

  it('matches exact names, aliases and compact speech', () => {
    expect(matchSpokenEntity(entities, 'Claude')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(entities, 'claude code')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(entities, 'open code')).toEqual({
      ok: true,
      id: 'opencode',
    })
  })

  it('matches fuzzy STT noise', () => {
    expect(matchSpokenEntity(entities, 'opencod')).toEqual({
      ok: true,
      id: 'opencode',
    })
  })

  it('detects ties as ambiguous', () => {
    const tied = [
      { id: 'claudex', displayName: 'Claudex', aliases: [] },
      { id: 'claudey', displayName: 'Claudey', aliases: [] },
    ]
    expect(matchSpokenEntity(tied, 'claudz')).toEqual({
      ok: false,
      errorCode: 'AMBIGUOUS_MATCH',
    })
  })

  it('returns not found for unrelated speech', () => {
    expect(matchSpokenEntity(entities, 'spotify')).toEqual({
      ok: false,
      errorCode: 'NOT_FOUND',
    })
  })
})

describe('AgentWorkspaceResolver', () => {
  it('resolves explicit agent and workspace hints', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(
      resolver.resolve({
        userId: 'u1',
        agentHint: 'claudito',
        workspaceHint: 'api',
      }),
    ).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'backend',
    })
    store.close()
  })

  it('never silently routes an explicit unknown agent', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1', agentHint: 'spotify' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'agent',
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        agentHint: 'claude',
        workspaceHint: 'nowhere',
      }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
      hintKind: 'workspace',
    })
    store.close()
  })

  it('does not resolve disabled agents', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1', agentHint: 'offline' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'agent',
    })
    store.close()
  })

  it('falls back to active context and workspace default agent', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    store.upsertUserContext('u1', {
      activeAgentId: 'claude',
      activeWorkspaceId: 'frontend',
    })
    expect(resolver.resolve({ userId: 'u1' })).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'frontend',
    })

    store.upsertUserContext('u1', { activeAgentId: null })
    expect(
      resolver.resolve({ userId: 'u1', workspaceHint: 'backend' }),
    ).toEqual({
      ok: true,
      agentId: 'opencode',
      workspaceId: 'backend',
      usedWorkspaceDefaultAgent: true,
    })
    store.close()
  })

  it('adopts workspace default on workspace switch and keeps sticky agent otherwise', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    store.upsertUserContext('u1', {
      activeAgentId: 'claude',
      activeWorkspaceId: 'backend',
    })
    expect(resolver.resolve({ userId: 'u1' })).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'backend',
    })
    expect(
      resolver.resolve({ userId: 'u1', workspaceHint: 'backend' }),
    ).toEqual({
      ok: true,
      agentId: 'opencode',
      workspaceId: 'backend',
      usedWorkspaceDefaultAgent: true,
    })
    expect(
      resolver.resolve({ userId: 'u1', workspaceHint: 'frontend' }),
    ).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'frontend',
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        agentHint: 'claude',
        workspaceHint: 'backend',
      }),
    ).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'backend',
    })
    store.close()
  })

  it('ignores a disabled workspace default agent on workspace switch', () => {
    const config = makeConfig((input) => {
      input['agents'] = {
        claude: {
          driver: 'claude-code',
          displayName: 'Claude Code',
          aliases: ['claude'],
          enabled: true,
          driverConfig: {},
        },
        offline: {
          driver: 'generic-cli',
          displayName: 'Offline',
          aliases: ['offline'],
          enabled: false,
          driverConfig: {},
        },
      }
      input['workspaces'] = {
        backend: {
          path: '/tmp/backend',
          displayName: 'Backend',
          aliases: ['backend'],
          defaultAgentId: 'offline',
          securityModeOverrides: {},
        },
      }
    })
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    store.upsertUserContext('u1', { activeAgentId: 'claude' })
    expect(
      resolver.resolve({ userId: 'u1', workspaceHint: 'backend' }),
    ).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'backend',
    })
    store.close()
  })

  it('persists context after a successful ask/switch', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(
      resolver.resolveAndPersist({ userId: 'u1', agentHint: 'claude' }).ok,
    ).toBe(true)
    const context = store.getUserContext('u1')
    expect(context?.activeAgentId).toBe('claude')
    expect(context?.activeWorkspaceId).toBeNull()
    store.close()
  })

  it('uses the single enabled agent as a last resort', () => {
    const config = makeConfig((input) => {
      input['agents'] = {
        only: {
          driver: 'generic-cli',
          displayName: 'Only Agent',
          aliases: [],
          enabled: true,
          driverConfig: {},
        },
      }
    })
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1' })).toEqual({
      ok: true,
      agentId: 'only',
      workspaceId: null,
    })
    store.close()
  })

  it('fails with AGENT_NOT_SPECIFIED when multiple agents exist and there is no context', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_SPECIFIED',
      hintKind: 'any',
    })
    store.close()
  })
})

describe('AgentWorkspaceResolver targetHint', () => {
  function targetConfig(): ReturnType<typeof makeConfig> {
    return makeConfig((input) => {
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
        hermes: {
          driver: 'hermes',
          displayName: 'Hermes',
          aliases: ['hermes'],
          enabled: true,
          driverConfig: {},
        },
        codex: {
          driver: 'codex',
          displayName: 'Codex',
          aliases: ['codex', 'backend'],
          enabled: true,
          driverConfig: {},
        },
        antigravity: {
          driver: 'antigravity',
          displayName: 'Antigravity',
          aliases: ['antigravity', 'agy'],
          enabled: true,
          driverConfig: {},
        },
      }
      input['workspaces'] = {
        backend: {
          path: '/tmp/backend',
          displayName: 'Backend API',
          aliases: ['backend', 'api'],
          defaultAgentId: 'opencode',
          securityModeOverrides: {},
        },
        lab: {
          path: '/tmp/lab',
          displayName: 'Voice Lab',
          aliases: ['lab', 'laboratorio'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        pin: {
          path: '/tmp/pin',
          displayName: 'Pin',
          aliases: ['pin'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        remoto: {
          path: '/tmp/remoto',
          displayName: 'Remoto',
          aliases: ['remoto'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        escritura: {
          path: '/tmp/escritura',
          displayName: 'Escritura',
          aliases: ['escritura'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        casa: {
          path: '/tmp/casa',
          displayName: 'Trabajo en Casa',
          aliases: ['trabajo en casa'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
        losangeles: {
          path: '/tmp/losangeles',
          displayName: 'Los Angeles',
          aliases: ['la'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
      }
    })
  }

  it.each([
    ['claude', 'claude', null, false],
    ['open code', 'opencode', null, false],
    ['lab', 'claude', 'lab', true],
    ['remoto', 'claude', 'remoto', true],
    ['escritura', 'claude', 'escritura', true],
    ['proyecto lab', 'claude', 'lab', true],
    ['el proyecto remoto', 'claude', 'remoto', true],
    ['project backend', 'opencode', 'backend', true],
    ['workspace api', 'opencode', 'backend', true],
    ['agente claude', 'claude', null, false],
    ['el agente hermes', 'hermes', null, false],
    ['agent codex', 'codex', null, false],
    ['antigravity', 'antigravity', null, false],
    ['agy', 'antigravity', null, false],
    ['antigravty', 'antigravity', null, false],
    ['Claude en lab', 'claude', 'lab', false],
    ['OpenCode en el proyecto remoto', 'opencode', 'remoto', false],
    ['Claude in backend', 'claude', 'backend', false],
    ['trabajo en casa', 'claude', 'casa', true],
    ['a la', 'claude', 'losangeles', true],
    ['claude y al proyecto backend', 'claude', 'backend', false],
    ['al agente claude y al proyecto backend', 'claude', 'backend', false],
    ['agente claude y el proyecto backend', 'claude', 'backend', false],
    ['claude y en el proyecto backend', 'claude', 'backend', false],
    ['proyecto backend y al agente claude', 'claude', 'backend', false],
    ['al proyecto backend y al agente claude', 'claude', 'backend', false],
    ['proyecto backend con el agente claude', 'claude', 'backend', false],
    ['backend y el agente claude', 'claude', 'backend', false],
    ['claude and the project backend', 'claude', 'backend', false],
    ['agent claude and project backend', 'claude', 'backend', false],
    ['project backend and agent claude', 'claude', 'backend', false],
    ['backend with the agent claude', 'claude', 'backend', false],
    ['project backend with agent claude', 'claude', 'backend', false],
    ['workspace backend and the agent claude', 'claude', 'backend', false],
  ])(
    'resolves %s',
    (targetHint, agentId, workspaceId, usedWorkspaceDefaultAgent) => {
      const config = targetConfig()
      const store = new SqliteStore(':memory:')
      const resolver = new AgentWorkspaceResolver(config, store)
      expect(resolver.resolve({ userId: 'u1', targetHint })).toEqual({
        ok: true,
        agentId,
        workspaceId,
        ...(usedWorkspaceDefaultAgent
          ? { usedWorkspaceDefaultAgent: true }
          : {}),
      })
      store.close()
    },
  )

  it.each([
    ['es-ES', 'al agente claude y al proyecto backend'],
    ['es-ES', 'al proyecto backend y al agente claude'],
    ['en-US', 'agent claude and the project backend'],
    ['en-US', 'project backend and agent claude'],
  ])('resolves compound target for locale %s: %s', (locale, targetHint) => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1', locale, targetHint })).toEqual({
      ok: true,
      agentId: 'claude',
      workspaceId: 'backend',
    })
    store.close()
  })

  it('fails closed for ambiguous and unknown targets', () => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    expect(resolver.resolve({ userId: 'u1', targetHint: 'backend' })).toEqual({
      ok: false,
      errorCode: 'AMBIGUOUS_MATCH',
      hintKind: 'any',
    })
    expect(resolver.resolve({ userId: 'u1', targetHint: 'spotify' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'any',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'proyecto nowhere' }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
      hintKind: 'workspace',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'agente spotify' }),
    ).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'agent',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'Claude en nowhere' }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
      hintKind: 'workspace',
    })
    store.close()
  })

  it('resolves fuzzy keyword and separator speech without homophone lists', () => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'la gente AGY y al proyecto laboratorio',
      }),
    ).toEqual({ ok: true, agentId: 'antigravity', workspaceId: 'lab' })
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'en-US',
        targetHint: 'woke space lab and agent claude',
      }),
    ).toEqual({ ok: true, agentId: 'claude', workspaceId: 'lab' })
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'proyecto pin y a la gente agy',
      }),
    ).toEqual({ ok: true, agentId: 'antigravity', workspaceId: 'pin' })
    store.close()
  })

  it('does not split hyphenated exact entity names across short separators', () => {
    const config = makeConfig((input) => {
      input['agents'] = {
        work: {
          driver: 'generic-cli',
          displayName: 'Work',
          aliases: ['work'],
          enabled: true,
          driverConfig: {},
        },
      }
      input['workspaces'] = {
        progress: {
          path: '/tmp/progress',
          displayName: 'Progress',
          aliases: ['progress'],
          defaultAgentId: 'work',
          securityModeOverrides: {},
        },
        'work-in-progress': {
          path: '/tmp/wip',
          displayName: 'Work In Progress',
          aliases: ['work-in-progress', 'work in progress'],
          defaultAgentId: 'work',
          securityModeOverrides: {},
        },
      }
    })
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    expect(splitAtFuzzySeparator('work-in-progress', ['in'])).toBeNull()
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'en-US',
        targetHint: 'work-in-progress',
      }),
    ).toEqual({
      ok: true,
      agentId: 'work',
      workspaceId: 'work-in-progress',
      usedWorkspaceDefaultAgent: true,
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'en-US',
        targetHint: 'work in progress',
      }),
    ).toEqual({
      ok: true,
      agentId: 'work',
      workspaceId: 'work-in-progress',
      usedWorkspaceDefaultAgent: true,
    })
    store.close()
  })

  it('preserves compound failures when prefixed targets fail (#83)', () => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)

    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'al proyecto pin y al agente nonexistent',
      }),
    ).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
      hintKind: 'agent',
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        locale: 'es-ES',
        targetHint: 'al agente claude y al proyecto nonexistent',
      }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
      hintKind: 'workspace',
    })
    store.close()
  })

  it('keeps explicit agentHint/workspaceHint precedence over targetHint', () => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(
      resolver.resolve({
        userId: 'u1',
        agentHint: 'hermes',
        workspaceHint: 'lab',
        targetHint: 'codex',
      }),
    ).toEqual({ ok: true, agentId: 'hermes', workspaceId: 'lab' })
    store.close()
  })
})
