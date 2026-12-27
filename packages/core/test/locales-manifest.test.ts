import { afterEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
  AgentWorkspaceResolver,
  DEFAULT_INVOCATION_NAMES,
  InvocationNamesSchema,
  LOCALE_MANIFEST,
  PLATFORM_RESERVED_WORDS,
  SqliteStore,
  SUPPORTED_LOCALES,
  VoiceLocaleCatalogSchema,
  extractAgentHint,
  getRegisteredLocales,
  localeEntryOf,
  registerVoiceLocale,
  resolveVoiceCatalog,
  unregisterVoiceLocale,
  validateInvocationNameForLocale,
  type SupportedLocale,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

afterEach(() => {
  for (const locale of getRegisteredLocales()) {
    if (locale !== 'en' && locale !== 'es') {
      unregisterVoiceLocale(locale)
    }
  }
})

function issuesFor(value: string, locale: string): unknown[] {
  const issues: unknown[] = []
  const ctx = {
    addIssue: (issue: unknown) => {
      issues.push(issue)
    },
  } as unknown as z.RefinementCtx
  validateInvocationNameForLocale(value, locale, ctx)
  return issues
}

describe('locale manifest', () => {
  it('is the single declarative source for supported locales', () => {
    expect(LOCALE_MANIFEST.map((entry) => entry.locale)).toEqual([
      'es-ES',
      'es-MX',
      'es-US',
      'en-US',
    ])
    expect(SUPPORTED_LOCALES).toEqual([
      'es-ES',
      'es-MX',
      'es-US',
      'en-US',
    ] satisfies SupportedLocale[])
    expect(DEFAULT_INVOCATION_NAMES).toEqual({
      'es-ES': 'mi agente',
      'es-MX': 'mi agente',
      'es-US': 'mi agente',
      'en-US': 'my agent',
    })
    expect(localeEntryOf('es-mx')).toMatchObject({
      locale: 'es-MX',
      voiceCatalog: 'es',
      language: 'Spanish',
      region: 'Mexico',
      label: 'Spanish (Mexico) — es-MX',
      defaultInvocationName: 'mi agente',
    })
    expect(localeEntryOf('fr-FR')).toBeUndefined()
  })

  it('derives InvocationNamesSchema locale keys from the manifest', () => {
    const names = Object.fromEntries(
      LOCALE_MANIFEST.map((entry) => [
        entry.locale,
        entry.defaultInvocationName,
      ]),
    )
    expect(InvocationNamesSchema.safeParse(names).success).toBe(true)
    expect(
      InvocationNamesSchema.safeParse({ 'es-ES': 'de agente' }).success,
    ).toBe(false)
  })

  it('expands catalog routing and invocation sections in en and es', () => {
    for (const locale of ['en', 'es'] as const) {
      const catalog = resolveVoiceCatalog(locale)
      expect(Array.isArray(catalog.routing.leadingNoise)).toBe(true)
      expect(Array.isArray(catalog.invocation.articlesAndPrepositions)).toBe(
        true,
      )
      expect(() => VoiceLocaleCatalogSchema.parse(catalog)).not.toThrow()
    }
    expect(resolveVoiceCatalog('es').routing).toMatchObject({
      agentKeywords: ['agente'],
      workspaceKeywords: ['proyecto', 'workspace', 'repositorio', 'repo'],
    })
    expect(resolveVoiceCatalog('en').routing).toMatchObject({
      agentKeywords: ['agent'],
      workspaceKeywords: ['project', 'workspace', 'repository', 'repo'],
    })
    expect(resolveVoiceCatalog('es').invocation.reservedWords).toEqual([
      'aplicación',
      'aplicacion',
    ])
    expect(resolveVoiceCatalog('en').invocation.reservedWords).toEqual([])
  })
})

describe('community locale catalog', () => {
  it('inherits base reverseCompoundSeparators on partial routing overrides', () => {
    registerVoiceLocale('es-test', {
      routing: { leadingNoise: ['che'] },
    })
    const inherited = resolveVoiceCatalog('es-test')
    expect(inherited.routing.leadingNoise).toEqual(['che'])
    expect(inherited.routing.reverseCompoundSeparators).toEqual([
      'y al agente',
      'y el agente',
      'con el agente',
      'con agente',
    ])

    registerVoiceLocale('es-test', {
      routing: { leadingNoise: ['che'], reverseCompoundSeparators: [] },
    })
    expect(
      resolveVoiceCatalog('es-test').routing.reverseCompoundSeparators,
    ).toEqual([])
  })

  it('defaults reverseCompoundSeparators to [] for full catalogs without it', () => {
    const en = resolveVoiceCatalog('en')
    const { reverseCompoundSeparators: _omitted, ...routing } = en.routing
    void _omitted
    const parsed = VoiceLocaleCatalogSchema.parse({ ...en, routing })
    expect(parsed.routing.reverseCompoundSeparators).toEqual([])
  })

  it('drives agent hints, workspace routing and invocation validation', () => {
    registerVoiceLocale('pt', {
      routing: {
        leadingNoise: ['fala', 'com'],
        postAgentConnectors: ['que'],
        commonWords: ['sobre', 'isto'],
        targetFillers: ['para', 'no'],
        singleTargetFillers: ['para'],
        agentKeywords: ['agente'],
        workspaceKeywords: ['projeto'],
        compoundSeparators: ['no projeto'],
      },
      invocation: {
        reservedWords: [],
        articlesAndPrepositions: ['de', 'para'],
      },
    })

    const agents = [
      { id: 'claude', displayName: 'Claude Code', aliases: ['claudio'] },
    ]
    expect(
      extractAgentHint(
        'fala com claudio que revise os testes',
        agents,
        'pt-BR',
      ),
    ).toEqual({
      agentHint: 'claude',
      prompt: 'revise os testes',
    })

    const config = makeConfig((input) => {
      input['agents'] = {
        claude: {
          driver: 'claude-code',
          displayName: 'Claude Code',
          aliases: ['claudio'],
          enabled: true,
          driverConfig: {},
        },
      }
      input['workspaces'] = {
        backend: {
          path: '/tmp/backend',
          displayName: 'Backend',
          aliases: ['servidor'],
          defaultAgentId: 'claude',
          securityModeOverrides: {},
        },
      }
    })
    const store = new SqliteStore(':memory:')
    try {
      const resolver = new AgentWorkspaceResolver(config, store)
      expect(
        resolver.resolve({
          userId: 'u1',
          locale: 'pt-BR',
          targetHint: 'para claudio',
        }),
      ).toEqual({ ok: true, agentId: 'claude', workspaceId: null })
      expect(
        resolver.resolve({
          userId: 'u1',
          locale: 'pt-BR',
          targetHint: 'claudio no projeto servidor',
        }),
      ).toEqual({ ok: true, agentId: 'claude', workspaceId: 'backend' })
    } finally {
      store.close()
    }

    expect(issuesFor('meu agente', 'pt-BR')).toHaveLength(0)
    expect(issuesFor('de agente', 'pt-BR')).not.toHaveLength(0)
    expect(issuesFor('alexa agente', 'pt-BR')).not.toHaveLength(0)
  })

  it('keeps platform reserved words fail-closed even when a locale allows all else', () => {
    expect([...PLATFORM_RESERVED_WORDS]).toEqual([
      'alexa',
      'amazon',
      'echo',
      'skill',
      'app',
    ])
    expect(Object.isFrozen(PLATFORM_RESERVED_WORDS)).toBe(true)
    registerVoiceLocale('xx', {
      routing: {
        leadingNoise: ['hey'],
        postAgentConnectors: ['to'],
        commonWords: ['what'],
        targetFillers: ['to'],
        singleTargetFillers: ['to'],
        agentKeywords: ['agent'],
        workspaceKeywords: ['project'],
        compoundSeparators: ['in'],
      },
      invocation: { reservedWords: [], articlesAndPrepositions: ['the'] },
    })
    const catalog = resolveVoiceCatalog('xx')
    expect(catalog.invocation.reservedWords).toEqual([])
    for (const word of ['alexa', 'amazon', 'echo', 'skill', 'app']) {
      expect(issuesFor(`${word} helper`, 'xx')).not.toHaveLength(0)
    }
  })

  it('does not leak articles between unrelated locales', () => {
    expect(issuesFor('de agente', 'en-US')).toHaveLength(0)
    expect(issuesFor('the agente', 'en-US')).not.toHaveLength(0)
    expect(issuesFor('the agente', 'es-ES')).toHaveLength(0)
    expect(issuesFor('de agente', 'es-ES')).not.toHaveLength(0)
  })

  it('invalidates cached routing when a locale is re-registered', () => {
    const agents = [
      { id: 'claude', displayName: 'Claude', aliases: ['claude'] },
    ]
    registerVoiceLocale('zz', {
      routing: {
        leadingNoise: ['foo'],
        postAgentConnectors: ['to'],
        commonWords: ['about'],
        targetFillers: ['to'],
        singleTargetFillers: ['to'],
        agentKeywords: ['agent'],
        workspaceKeywords: ['project'],
        compoundSeparators: ['in'],
      },
      invocation: { reservedWords: [], articlesAndPrepositions: ['the'] },
    })
    expect(extractAgentHint('foo claude please check', agents, 'zz')).toEqual({
      agentHint: 'claude',
      prompt: 'please check',
    })
    registerVoiceLocale('zz', {
      routing: {
        leadingNoise: ['bar'],
        postAgentConnectors: ['to'],
        commonWords: ['about'],
        targetFillers: ['to'],
        singleTargetFillers: ['to'],
        agentKeywords: ['agent'],
        workspaceKeywords: ['project'],
        compoundSeparators: ['in'],
      },
      invocation: { reservedWords: [], articlesAndPrepositions: ['the'] },
    })
    expect(extractAgentHint('foo claude please check', agents, 'zz')).toEqual({
      prompt: 'foo claude please check',
    })
  })
})
