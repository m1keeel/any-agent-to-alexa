import { describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  SqliteStore,
  damerauLevenshtein,
  damerauLevenshteinBounded,
  matchSpokenEntity,
  normalizeSpokenTerm,
  splitAtFuzzySeparator,
  type EntityMatchResult,
  type MatchableEntity,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

function referenceDamerauLevenshtein(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  const rows = a.length + 1
  const cols = b.length + 1
  const matrix: number[][] = Array.from({ length: rows }, () =>
    new Array<number>(cols).fill(0),
  )
  for (let i = 0; i < rows; i += 1) {
    matrix[i]![0] = i
  }
  for (let j = 0; j < cols; j += 1) {
    matrix[0]![j] = j
  }
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let value = Math.min(
        matrix[i - 1]![j]! + 1,
        matrix[i]![j - 1]! + 1,
        matrix[i - 1]![j - 1]! + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, matrix[i - 2]![j - 2]! + 1)
      }
      matrix[i]![j] = value
    }
  }
  return matrix[a.length]![b.length]!
}

function referenceMatchSpokenEntity(
  entities: MatchableEntity[],
  hint: string,
): EntityMatchResult {
  const compactTerm = (value: string): string => value.replace(/\s+/g, '')
  const toResult = (ids: string[]): EntityMatchResult | null => {
    if (ids.length === 0) {
      return null
    }
    if (ids.length > 1) {
      return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
    }
    return { ok: true, id: ids[0]! }
  }
  const collect = (predicate: (candidate: string) => boolean): string[] => {
    const ids = new Set<string>()
    for (const entity of entities) {
      if (
        [entity.id, entity.displayName, ...entity.aliases].some((candidate) =>
          predicate(candidate),
        )
      ) {
        ids.add(entity.id)
      }
    }
    return [...ids]
  }
  const normalizedHint = normalizeSpokenTerm(hint)
  if (normalizedHint === '') {
    return { ok: false, errorCode: 'NOT_FOUND' }
  }
  const exact = toResult(
    collect((candidate) => normalizeSpokenTerm(candidate) === normalizedHint),
  )
  if (exact !== null) {
    return exact
  }
  const compactHint = compactTerm(normalizedHint)
  const compactMatch = toResult(
    collect(
      (candidate) =>
        compactTerm(normalizeSpokenTerm(candidate)) === compactHint,
    ),
  )
  if (compactMatch !== null) {
    return compactMatch
  }
  let bestDistance = Number.POSITIVE_INFINITY
  let bestIds: string[] = []
  for (const entity of entities) {
    for (const candidate of [
      entity.id,
      entity.displayName,
      ...entity.aliases,
    ]) {
      const normalizedCandidate = normalizeSpokenTerm(candidate)
      if (normalizedCandidate === '') {
        continue
      }
      const distance = referenceDamerauLevenshtein(
        normalizedHint,
        normalizedCandidate,
      )
      const maxLen = Math.max(normalizedHint.length, normalizedCandidate.length)
      const similarity = maxLen === 0 ? 1 : 1 - distance / maxLen
      const accepted =
        (maxLen >= 5 && distance <= 2) || (similarity >= 0.72 && distance > 0)
      if (!accepted) {
        continue
      }
      if (distance < bestDistance) {
        bestDistance = distance
        bestIds = [entity.id]
      } else if (distance === bestDistance && !bestIds.includes(entity.id)) {
        bestIds.push(entity.id)
      }
    }
  }
  if (bestIds.length === 0) {
    return { ok: false, errorCode: 'NOT_FOUND' }
  }
  if (bestIds.length > 1) {
    return { ok: false, errorCode: 'AMBIGUOUS_MATCH' }
  }
  return { ok: true, id: bestIds[0]! }
}

function buildLargeEntitySet(): {
  agents: MatchableEntity[]
  workspaces: MatchableEntity[]
} {
  const agents: MatchableEntity[] = [
    { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
    { id: 'opencode', displayName: 'OpenCode', aliases: ['open code'] },
    { id: 'hermes', displayName: 'Hermes', aliases: ['hermes'] },
    { id: 'codex', displayName: 'Codex', aliases: ['codex'] },
    { id: 'antigravity', displayName: 'Antigravity', aliases: ['agy'] },
    { id: 'labs', displayName: 'Labs', aliases: [] },
    { id: 'orchestrator', displayName: 'Orchestrator', aliases: [] },
  ]
  while (agents.length < 25) {
    const index = agents.length - 6
    agents.push({
      id: `filler-agent-${index}`,
      displayName: `Filler Agent ${index}`,
      aliases: [`fillerbot${index}`],
    })
  }

  const workspaces: MatchableEntity[] = [
    { id: 'backend', displayName: 'Backend API', aliases: ['backend', 'api'] },
    {
      id: 'frontend',
      displayName: 'Frontend',
      aliases: ['frontend', 'web'],
    },
    { id: 'site-x', displayName: 'Site X', aliases: ['sitex'] },
    { id: 'site-y', displayName: 'Site Y', aliases: ['sitey'] },
    {
      id: 'reading-room',
      displayName: 'Reading Room',
      aliases: ['readingroom'],
    },
  ]
  while (workspaces.length < 55) {
    const index = workspaces.length - 4
    workspaces.push({
      id: `filler-workspace-${index}`,
      displayName: `Filler Workspace ${index}`,
      aliases: [`projectfiller${index}`],
    })
  }
  return { agents, workspaces }
}

function largeResolverConfig(
  agents: MatchableEntity[],
  workspaces: MatchableEntity[],
): ReturnType<typeof makeConfig> {
  return makeConfig((input) => {
    input['agents'] = Object.fromEntries(
      agents.map((agent) => [
        agent.id,
        {
          driver: 'generic-cli',
          displayName: agent.displayName,
          aliases: agent.aliases,
          enabled: true,
          driverConfig: {},
        },
      ]),
    )
    input['workspaces'] = Object.fromEntries(
      workspaces.map((workspace) => [
        workspace.id,
        {
          path: `/tmp/${workspace.id}`,
          displayName: workspace.displayName,
          aliases: workspace.aliases,
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
      ]),
    )
  })
}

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

  it('matches known OSA cases across edits, empty strings and asymmetry', () => {
    expect(damerauLevenshtein('', '')).toBe(0)
    expect(damerauLevenshtein('abc', 'abc')).toBe(0)
    expect(damerauLevenshtein('', 'abc')).toBe(3)
    expect(damerauLevenshtein('abc', '')).toBe(3)
    expect(damerauLevenshtein('abc', 'abxc')).toBe(1)
    expect(damerauLevenshtein('abxc', 'abc')).toBe(1)
    expect(damerauLevenshtein('abc', 'abd')).toBe(1)
    expect(damerauLevenshtein('ab', 'ba')).toBe(1)
    expect(damerauLevenshtein('ca', 'abc')).toBe(3)
    expect(damerauLevenshtein('kitten', 'sitting')).toBe(3)
    expect(damerauLevenshtein('a', 'abc')).toBe(2)
    expect(damerauLevenshtein('abc', 'a')).toBe(2)
  })

  it('matches the full distance when within bound and aborts otherwise', () => {
    expect(damerauLevenshteinBounded('claude', 'claued', 1)).toBe(1)
    expect(damerauLevenshteinBounded('claude', 'claued', 0)).toBeNull()
    expect(damerauLevenshteinBounded('kitten', 'sitting', 2)).toBeNull()
    expect(damerauLevenshteinBounded('kitten', 'sitting', 3)).toBe(3)
    expect(damerauLevenshteinBounded('abc', '', 3)).toBe(3)
    expect(damerauLevenshteinBounded('abc', '', 2)).toBeNull()
    expect(damerauLevenshteinBounded('ca', 'abc', 2)).toBeNull()
    expect(damerauLevenshteinBounded('ca', 'abc', 3)).toBe(3)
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

describe('fuzzy router parity on 25 agents / 55 workspaces', () => {
  const { agents, workspaces } = buildLargeEntitySet()
  const config = largeResolverConfig(agents, workspaces)

  it('matches the reference algorithm for every hint category', () => {
    const hints = [
      '',
      '   ',
      'claude',
      'Claude Code',
      'claudecode',
      'open code',
      'opencode',
      'claued',
      'claxxe',
      'orchestrxtyr',
      'orchestrxzyr',
      'labz',
      'antigravty',
      'agy',
      'backend',
      'Backend API',
      'backendapi',
      'sitez',
      'sitex',
      'readingroom',
      'fillerbot7',
      'filler agent 7',
      'qqqqqqqqzzzzzzzz',
      '1234',
    ]
    for (const hint of hints) {
      expect(matchSpokenEntity(agents, hint)).toEqual(
        referenceMatchSpokenEntity(agents, hint),
      )
      expect(matchSpokenEntity(workspaces, hint)).toEqual(
        referenceMatchSpokenEntity(workspaces, hint),
      )
    }
  })

  it('covers exact, compact, fuzzy, ambiguity and miss outcomes', () => {
    expect(matchSpokenEntity(agents, 'claude')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(agents, 'claudecode')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(agents, 'claued')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(agents, 'claxxe')).toEqual({
      ok: true,
      id: 'claude',
    })
    expect(matchSpokenEntity(agents, 'orchestrxtyr')).toEqual({
      ok: true,
      id: 'orchestrator',
    })
    expect(matchSpokenEntity(agents, 'orchestrxzyr')).toEqual({
      ok: true,
      id: 'orchestrator',
    })
    expect(matchSpokenEntity(agents, 'labz')).toEqual({
      ok: true,
      id: 'labs',
    })
    expect(matchSpokenEntity(workspaces, 'backendapi')).toEqual({
      ok: true,
      id: 'backend',
    })
    expect(matchSpokenEntity(workspaces, 'sitez')).toEqual({
      ok: false,
      errorCode: 'AMBIGUOUS_MATCH',
    })
    expect(matchSpokenEntity(agents, 'qqqqqqqqzzzzzzzz')).toEqual({
      ok: false,
      errorCode: 'NOT_FOUND',
    })
  })

  it('keeps resolver behavior and returns isolated entity lists', () => {
    const store = new SqliteStore(':memory:')
    try {
      const resolver = new AgentWorkspaceResolver(config, store)
      expect(resolver.enabledAgentEntities()).toHaveLength(25)
      expect(resolver.workspaceEntities()).toHaveLength(55)
      const agentCopy = resolver.enabledAgentEntities()
      agentCopy.pop()
      expect(resolver.enabledAgentEntities()).toHaveLength(25)

      expect(
        resolver.resolve({
          userId: 'u1',
          agentHint: 'claued',
          workspaceHint: 'backendapi',
        }),
      ).toEqual({ ok: true, agentId: 'claude', workspaceId: 'backend' })
      expect(resolver.resolve({ userId: 'u1', agentHint: 'labz' })).toEqual({
        ok: true,
        agentId: 'labs',
        workspaceId: null,
      })
      expect(
        resolver.resolve({ userId: 'u1', workspaceHint: 'sitez' }),
      ).toEqual({
        ok: false,
        errorCode: 'AMBIGUOUS_MATCH',
        hintKind: 'workspace',
      })
      expect(
        resolver.resolve({ userId: 'u1', agentHint: 'qqqqqqqqzzzzzzzz' }),
      ).toEqual({
        ok: false,
        errorCode: 'AGENT_NOT_FOUND',
        hintKind: 'agent',
      })
    } finally {
      store.close()
    }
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
