import { describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  SqliteStore,
  damerauLevenshtein,
  matchSpokenEntity,
  normalizeSpokenTerm,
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
    })
    expect(
      resolver.resolve({
        userId: 'u1',
        agentHint: 'claude',
        workspaceHint: 'nowhere',
      }),
    ).toEqual({ ok: false, errorCode: 'WORKSPACE_NOT_FOUND' })
    store.close()
  })

  it('does not resolve disabled agents', () => {
    const config = workspaceConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1', agentHint: 'offline' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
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
          aliases: ['lab'],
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
    ['claude', 'claude', null],
    ['open code', 'opencode', null],
    ['lab', 'claude', 'lab'],
    ['remoto', 'claude', 'remoto'],
    ['escritura', 'claude', 'escritura'],
    ['proyecto lab', 'claude', 'lab'],
    ['el proyecto remoto', 'claude', 'remoto'],
    ['project backend', 'opencode', 'backend'],
    ['workspace api', 'opencode', 'backend'],
    ['agente claude', 'claude', null],
    ['el agente hermes', 'hermes', null],
    ['agent codex', 'codex', null],
    ['antigravity', 'antigravity', null],
    ['agy', 'antigravity', null],
    ['antigravty', 'antigravity', null],
    ['Claude en lab', 'claude', 'lab'],
    ['OpenCode en el proyecto remoto', 'opencode', 'remoto'],
    ['Claude in backend', 'claude', 'backend'],
    ['trabajo en casa', 'claude', 'casa'],
    ['a la', 'claude', 'losangeles'],
  ])('resolves %s', (targetHint, agentId, workspaceId) => {
    const config = targetConfig()
    const store = new SqliteStore(':memory:')
    const resolver = new AgentWorkspaceResolver(config, store)
    expect(resolver.resolve({ userId: 'u1', targetHint })).toEqual({
      ok: true,
      agentId,
      workspaceId,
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
    })
    expect(resolver.resolve({ userId: 'u1', targetHint: 'spotify' })).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'proyecto nowhere' }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'agente spotify' }),
    ).toEqual({
      ok: false,
      errorCode: 'AGENT_NOT_FOUND',
    })
    expect(
      resolver.resolve({ userId: 'u1', targetHint: 'Claude en nowhere' }),
    ).toEqual({
      ok: false,
      errorCode: 'WORKSPACE_NOT_FOUND',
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
