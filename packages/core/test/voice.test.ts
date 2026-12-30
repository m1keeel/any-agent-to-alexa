import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_FALLBACK_LOCALE,
  VoiceFormatter,
  VoiceLocaleCatalogSchema,
  dialogMessage,
  dialogStrings,
  formatterText,
  getRegisteredLocales,
  message,
  normalizeLocaleTag,
  primaryLanguageSubtag,
  registerVoiceLocale,
  resolveVoiceCatalog,
  speechLanguage,
  unregisterVoiceLocale,
  type PartialVoiceLocaleCatalog,
  type VoiceLocaleCatalog,
} from '../src/index.js'

const BUILTIN_LOCALE_TAGS = new Set(['en', 'es'])

afterEach(() => {
  for (const locale of getRegisteredLocales()) {
    if (!BUILTIN_LOCALE_TAGS.has(locale)) {
      unregisterVoiceLocale(locale)
    }
  }
})

describe('VoiceFormatter.buildPrompt', () => {
  it('adds Spanish and English voice instructions', () => {
    const formatter = new VoiceFormatter()
    const spanish = formatter.buildPrompt('¿Cuántas PRs hay?', 'es-ES')
    expect(spanish).toContain('voz alta')
    expect(spanish).toContain('¿Cuántas PRs hay?')

    const english = formatter.buildPrompt('How many PRs?', 'en-US')
    expect(english).toContain('read aloud')
    expect(english).toContain('How many PRs?')
  })
})

describe('VoiceFormatter.formatForSpeech', () => {
  it('strips markdown, code, links, URLs and long paths', () => {
    const formatter = new VoiceFormatter()
    const raw = [
      '# Result',
      '',
      '**Bold** and *italic* with [the docs](https://example.com/docs) and `code`.',
      '',
      '- first item',
      '- second item',
      '',
      'More at https://example.com/very/long/path',
      '',
      'File: /Users/mikel/dev/repo/src/app.ts',
    ].join('\n')
    const spoken = formatter.formatForSpeech(raw, undefined, 'en-US')
    expect(spoken).not.toContain('#')
    expect(spoken).not.toContain('**')
    expect(spoken).not.toContain('`')
    expect(spoken).not.toContain('http')
    expect(spoken).not.toContain('/Users')
    expect(spoken).toContain('app.ts')
    expect(spoken).toContain('a link')
    expect(spoken).toContain('the docs')
  })

  it('replaces a message that was entirely a code block', () => {
    const formatter = new VoiceFormatter()
    expect(
      formatter.formatForSpeech('```ts\nconst x = 1;\n```', undefined, 'es-ES'),
    ).toBe(
      'He generado un bloque de código. Consúltalo en el historial de tareas.',
    )
    expect(
      formatter.formatForSpeech('```ts\nconst x = 1;\n```', undefined, 'en-US'),
    ).toContain('code block')
  })

  it('removes fenced code but keeps surrounding prose', () => {
    const formatter = new VoiceFormatter()
    const spoken = formatter.formatForSpeech(
      "Done.\n```js\nconsole.log('x')\n```\nThe tests pass.",
      undefined,
      'en-US',
    )
    expect(spoken).not.toContain('console.log')
    expect(spoken).toContain('Done')
    expect(spoken).toContain('tests pass')
  })

  it('prefers a pre-formatted summary', () => {
    const formatter = new VoiceFormatter()
    const spoken = formatter.formatForSpeech(
      'raw long text',
      'Short summary.',
      'en-US',
    )
    expect(spoken).toBe('Short summary.')
  })

  it('clamps to maxSentences', () => {
    const formatter = new VoiceFormatter({ maxSentences: 2 })
    const spoken = formatter.formatForSpeech(
      'One. Two. Three. Four.',
      undefined,
      'en-US',
    )
    expect(spoken).toBe('One. Two.')
  })

  it('clamps to maxSpokenChars without cutting mid-word', () => {
    const formatter = new VoiceFormatter({
      maxSpokenChars: 100,
      maxSentences: 10,
    })
    const raw =
      'This is a deliberately verbose answer with many words that should be shortened ' +
      'because the speaker only has a small window to say something useful.'
    const spoken = formatter.formatForSpeech(raw, undefined, 'en-US')
    expect(spoken.length).toBeLessThanOrEqual(100)
    expect(spoken.endsWith('...')).toBe(true)
    expect(spoken).not.toMatch(/\s\.\.\.$/)
  })

  it('replaces TTS-hostile symbols with spaces', () => {
    const formatter = new VoiceFormatter()
    expect(
      formatter.formatForSpeech(
        'foo^bar~baz|qux\\quux<tag>end`tail',
        undefined,
        'en-US',
      ),
    ).toBe('foo bar baz qux quux tag end tail')
    expect(
      formatter.formatForSpeech('Área 10m² y volumen 5m³', undefined, 'es-ES'),
    ).toBe('Área 10m y volumen 5m')
  })

  it('keeps normal speech punctuation and UTF-8 accents', () => {
    const formatter = new VoiceFormatter()
    const raw = '¿Qué tal? ¡Bien! (sí) 50% $5 €10 - año/canción: "ok"; \'fin\'.'
    expect(formatter.formatForSpeech(raw, undefined, 'es-ES')).toBe(raw)
  })

  it('returns a localized empty-response message when only symbols remain', () => {
    const formatter = new VoiceFormatter()
    expect(
      formatter.formatForSpeech('^~|\\<>`²³¹', undefined, 'es-ES'),
    ).toContain('ninguna respuesta')
    expect(
      formatter.formatForSpeech('^~|\\<>`²³¹', undefined, 'en-US'),
    ).toContain('did not return')
  })

  it('returns a localized empty-response message', () => {
    const formatter = new VoiceFormatter()
    expect(formatter.formatForSpeech('   ', undefined, 'es-ES')).toContain(
      'ninguna respuesta',
    )
    expect(formatter.formatForSpeech('', undefined, 'en-US')).toContain(
      'did not return',
    )
  })

  it.each(['es-US', 'es-ES'])(
    'normalizes technical slugs and versions for speaking in %s',
    (locale) => {
      const formatter = new VoiceFormatter()
      expect(
        formatter.formatForSpeech(
          'Revisa first-svelte-app, i-can-see-you y my_service_worker.',
          undefined,
          locale,
        ),
      ).toBe('Revisa first svelte app, i can see you y my service worker.')
      expect(
        formatter.formatForSpeech(
          'Actualiza a 24.13.0 y v2.0.14.',
          undefined,
          locale,
        ),
      ).toBe('Actualiza a 24 punto 13 punto 0 y versión 2 punto 0 punto 14.')
    },
  )

  it('leaves Spanish compounds, decimals, IPs and filenames intact', () => {
    const formatter = new VoiceFormatter()
    const raw = 'Es teórico-práctico, 3.14 en 127.0.0.1 y app.ts.'
    expect(formatter.formatForSpeech(raw, undefined, 'es-ES')).toBe(raw)
  })

  it('keeps archives and CLI flags intact while normalizing sentence-final versions', () => {
    const formatter = new VoiceFormatter()
    expect(
      formatter.formatForSpeech(
        'Revisa 1.2.3.tar.gz y ejecuta --no-verify-ssl con v2.0.14.',
        undefined,
        'es-ES',
      ),
    ).toBe(
      'Revisa 1.2.3.tar.gz y ejecuta --no-verify-ssl con versión 2 punto 0 punto 14.',
    )
  })

  it('keeps English technical formatting unchanged', () => {
    const formatter = new VoiceFormatter()
    const raw = 'Check first-svelte-app and my_service_worker for 24.13.0.'
    expect(formatter.formatForSpeech(raw, undefined, 'en-US')).toBe(raw)
  })

  it('provides explicit Spanish prompt guidance for technical identifiers', () => {
    const raw = JSON.parse(
      readFileSync(
        new URL('../src/voice/locales/es.json', import.meta.url),
        'utf8',
      ),
    ) as unknown
    expect(VoiceLocaleCatalogSchema.safeParse(raw).success).toBe(true)
    const instruction = formatterText('es', 'promptInstruction')
    expect(instruction).toContain('voz alta')
    expect(instruction).toContain('versión 24 punto 13')
  })
})

const LOCALES_DIR = new URL('../src/voice/locales/', import.meta.url)
const LOCALE_FILES = readdirSync(LOCALES_DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()

interface RawLocale {
  locale: string
  raw: unknown
}

const RAW_LOCALES: RawLocale[] = LOCALE_FILES.map((file) => ({
  locale: file.slice(0, -'.json'.length),
  raw: JSON.parse(readFileSync(new URL(file, LOCALES_DIR), 'utf8')) as unknown,
}))

function rawCatalog(locale: string): VoiceLocaleCatalog {
  const entry = RAW_LOCALES.find((candidate) => candidate.locale === locale)
  if (entry === undefined) {
    throw new Error(`Missing voice locale file: ${locale}.json`)
  }
  return VoiceLocaleCatalogSchema.parse(entry.raw)
}

const NAMESPACES = ['messages', 'formatter', 'dialog'] as const
type Namespace = (typeof NAMESPACES)[number]
const ARRAY_NAMESPACES = ['routing', 'invocation'] as const
type ArrayNamespace = (typeof ARRAY_NAMESPACES)[number]

function namespaceOf(
  catalog: VoiceLocaleCatalog,
  namespace: Namespace,
): Record<string, string> {
  return catalog[namespace] as unknown as Record<string, string>
}

function arrayNamespaceOf(
  catalog: VoiceLocaleCatalog,
  namespace: ArrayNamespace,
): Record<string, string[]> {
  return catalog[namespace] as unknown as Record<string, string[]>
}

const PLACEHOLDER_PATTERN = /\{([A-Za-z0-9_]+)\}/gu

function placeholderTokens(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER_PATTERN)]
    .map((match) => match[1] ?? '')
    .sort()
}

describe('voice locale catalogs', () => {
  it('keeps ASR homophones out of the literal locale catalogs', () => {
    for (const file of LOCALE_FILES) {
      const raw = readFileSync(new URL(file, LOCALES_DIR), 'utf8')
      expect(raw.toLowerCase()).not.toContain('la gente')
      expect(raw.toLowerCase()).not.toContain('woke space')
    }
  })

  it('registers English and Spanish as built-in locales', () => {
    expect(getRegisteredLocales()).toEqual(expect.arrayContaining(['en', 'es']))
  })

  it('registers exactly one locale per catalog file', () => {
    const files = LOCALE_FILES.map((file) => file.slice(0, -'.json'.length))
    expect([...getRegisteredLocales()].sort()).toEqual(files.sort())
  })

  it.each(RAW_LOCALES)(
    '$locale validates against the catalog schema',
    ({ raw }) => {
      expect(() => VoiceLocaleCatalogSchema.parse(raw)).not.toThrow()
    },
  )

  it.each(RAW_LOCALES)(
    '$locale is stored complete and unchanged',
    ({ locale }) => {
      expect(resolveVoiceCatalog(locale)).toEqual(rawCatalog(locale))
    },
  )

  it('validates every registered locale', () => {
    for (const locale of getRegisteredLocales()) {
      expect(() =>
        VoiceLocaleCatalogSchema.parse(resolveVoiceCatalog(locale)),
      ).not.toThrow()
    }
  })

  it.each(
    RAW_LOCALES.filter(({ locale }) => locale !== DEFAULT_FALLBACK_LOCALE),
  )(
    '$locale keeps keys and placeholders in parity with the reference catalog',
    ({ locale: _locale, raw }) => {
      const reference = rawCatalog(DEFAULT_FALLBACK_LOCALE)
      const catalog = VoiceLocaleCatalogSchema.parse(raw)

      for (const namespace of NAMESPACES) {
        const expected = namespaceOf(reference, namespace)
        const actual = namespaceOf(catalog, namespace)

        expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort())

        for (const [key, referenceValue] of Object.entries(expected)) {
          const translatedValue = actual[key]
          expect(translatedValue).toBeDefined()
          if (typeof referenceValue === 'boolean') {
            expect(typeof translatedValue).toBe('boolean')
          } else if (typeof referenceValue === 'string') {
            expect(placeholderTokens(String(translatedValue ?? ''))).toEqual(
              placeholderTokens(referenceValue),
            )
          }
        }
      }

      for (const namespace of ARRAY_NAMESPACES) {
        const expected = arrayNamespaceOf(reference, namespace)
        const actual = arrayNamespaceOf(catalog, namespace)
        expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort())
        for (const [key, referenceValue] of Object.entries(expected)) {
          const translatedValue = actual[key]
          expect(Array.isArray(translatedValue)).toBe(true)
          expect(Array.isArray(referenceValue)).toBe(true)
          for (const entry of translatedValue ?? []) {
            expect(typeof entry).toBe('string')
            expect(entry.trim()).not.toBe('')
          }
        }
      }
    },
  )
})

describe('hierarchical voice locale resolution', () => {
  it('resolves exact BCP-47 tags', () => {
    expect(resolveVoiceCatalog('es-ES')).toBe(resolveVoiceCatalog('es'))
    expect(resolveVoiceCatalog('en-US')).toBe(resolveVoiceCatalog('en'))
    expect(message('es-ES', 'cancelDone')).toBe('Vale, he cancelado la tarea.')
    expect(message('en-US', 'cancelDone')).toBe('Okay, I cancelled the task.')
  })

  it.each([
    ['es-AR', 'es'],
    ['en-GB', 'en'],
    ['es_MX', 'es'],
    [' ES-AR ', 'es'],
  ] as const)('falls back from %s to the base language %s', (locale, base) => {
    expect(resolveVoiceCatalog(locale)).toBe(resolveVoiceCatalog(base))
    expect(message(locale, 'noJob')).toBe(message(base, 'noJob'))
  })

  it.each(['ja-JP', 'fr-FR', '', '   ', 'xx-YY'] as const)(
    'falls back from %j to the reference locale',
    (locale) => {
      expect(resolveVoiceCatalog(locale)).toBe(
        resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE),
      )
      expect(message(locale, 'cancelDone')).toBe(
        message(DEFAULT_FALLBACK_LOCALE, 'cancelDone'),
      )
    },
  )

  it('normalizes separators, case and surrounding whitespace', () => {
    expect(normalizeLocaleTag(' ES_mx ')).toBe('es-mx')
    expect(primaryLanguageSubtag('es-mx')).toBe('es')
    expect(primaryLanguageSubtag('es')).toBe('es')
    expect(primaryLanguageSubtag('')).toBe('')
    expect(message(' ES_MX ', 'noJob')).toBe(message('es', 'noJob'))
  })
})

describe('runtime voice locale registration', () => {
  it('registers a new language and resolves its regional tags', () => {
    const portuguese = registerVoiceLocale('pt', {
      messages: {
        cancelDone: 'Certo, cancelei a tarefa.',
        noJob: 'Ainda não pediste nada a nenhum agente.',
      },
      formatter: {
        promptInstruction: 'Responde em português para ser lido em voz alta.',
        codeBlockOnly:
          'Gerei um bloco de código. Consulta-o no histórico de tarefas.',
        linkLabel: 'uma ligação',
      },
      dialog: { goodbye: 'Até logo.' },
    })

    expect(portuguese.messages.cancelDone).toBe('Certo, cancelei a tarefa.')
    expect(portuguese.dialog.welcome).toBe(
      rawCatalog(DEFAULT_FALLBACK_LOCALE).dialog.welcome,
    )
    expect(getRegisteredLocales()).toContain('pt')

    expect(message('pt-BR', 'cancelDone')).toBe('Certo, cancelei a tarefa.')
    expect(message('pt-PT', 'noJob')).toBe(
      'Ainda não pediste nada a nenhum agente.',
    )
    expect(dialogStrings('pt-BR').goodbye).toBe('Até logo.')
    expect(dialogStrings('pt-BR').welcome).toBe(
      rawCatalog(DEFAULT_FALLBACK_LOCALE).dialog.welcome,
    )

    const formatter = new VoiceFormatter()
    expect(formatter.buildPrompt('Quantos PRs?', 'pt-BR')).toBe(
      'Responde em português para ser lido em voz alta.\n\nQuantos PRs?',
    )
    expect(
      formatter.formatForSpeech('https://example.com', undefined, 'pt-BR'),
    ).toBe('uma ligação')
    expect(
      formatter.formatForSpeech('```ts\nconst x = 1;\n```', undefined, 'pt-BR'),
    ).toBe('Gerei um bloco de código. Consulta-o no histórico de tarefas.')
  })

  it('deep-merges a partial regional override over its base language', () => {
    const spanish = resolveVoiceCatalog('es')
    const spanishSpain = resolveVoiceCatalog('es-ES')
    const spanishMexicoBefore = resolveVoiceCatalog('es-MX')

    registerVoiceLocale('es-MX', {
      messages: { cancelDone: 'Listo, cancelé la tarea.' },
    })

    const mexican = resolveVoiceCatalog('es-MX')
    expect(mexican).not.toBe(spanishMexicoBefore)
    expect(message('es-MX', 'cancelDone')).toBe('Listo, cancelé la tarea.')
    expect(message('es-MX', 'noJob')).toBe(spanish.messages.noJob)
    expect(formatterText('es-MX', 'linkLabel')).toBe(
      formatterText('es', 'linkLabel'),
    )
    expect(dialogStrings('es-MX')).toEqual(spanish.dialog)
    expect(Object.keys(mexican.messages).sort()).toEqual(
      Object.keys(spanish.messages).sort(),
    )

    expect(resolveVoiceCatalog('es-ES')).toBe(spanishSpain)
    expect(resolveVoiceCatalog('es').messages.cancelDone).toBe(
      'Vale, he cancelado la tarea.',
    )
  })

  it('rejects unknown keys instead of storing an invalid catalog', () => {
    expect(() =>
      registerVoiceLocale('de', {
        messages: { notAKey: 'x' },
      } as unknown as PartialVoiceLocaleCatalog),
    ).toThrow()
    expect(getRegisteredLocales()).not.toContain('de')
  })
})

describe('backward-compatible voice helpers', () => {
  it('replaces message placeholders', () => {
    expect(message('en-US', 'contextSwitched', { agent: 'Claude' })).toBe(
      'Okay, I will use Claude from now on.',
    )
    expect(
      message('es-ES', 'contextSwitchedWorkspace', {
        agent: 'Claude',
        workspace: 'backend',
      }),
    ).toBe('Vale, a partir de ahora usaré Claude en backend.')
  })

  it('exposes formatter and dialog catalog accessors', () => {
    expect(formatterText('es-ES', 'codeBlockOnly')).toBe(
      'He generado un bloque de código. Consúltalo en el historial de tareas.',
    )
    expect(dialogStrings('es-ES').switchEmptyReprompt).toBe(
      'Por ejemplo: cambia a {agent}, o usa el proyecto backend.',
    )
  })

  it('interpolates the agent without hardcoding Claude in runtime voice templates', () => {
    for (const locale of ['en', 'es']) {
      const catalog = resolveVoiceCatalog(locale)
      expect(catalog.messages.agentNotSpecified).not.toContain('Claude')
      expect(catalog.messages.agentNotSpecified).toContain('{agent}')
      for (const key of [
        'welcome',
        'welcomeReprompt',
        'askEmptyReprompt',
        'switchEmptyReprompt',
        'help',
        'helpReprompt',
        'fallback',
        'fallbackReprompt',
      ] as const) {
        expect(catalog.dialog[key], `${locale}.${key}`).not.toContain('Claude')
        expect(catalog.dialog[key], `${locale}.${key}`).toContain('{agent}')
      }
    }

    const enFallback = message('en-US', 'genericAgent')
    const esFallback = message('es-ES', 'genericAgent')
    expect(enFallback).toBe('your agent')
    expect(esFallback).toBe('tu agente')
    expect(message('en-US', 'agentNotSpecified', { agent: enFallback })).toBe(
      'Tell me which agent to use, for example: tell your agent to check the tests.',
    )
    const esAgentNotSpecified = message('es-ES', 'agentNotSpecified', {
      agent: esFallback,
    })
    expect(esAgentNotSpecified).toBe(
      'Dime qué agente usar, por ejemplo: dile a tu agente que revise los tests.',
    )
    expect(esAgentNotSpecified).not.toContain('a el')
    expect(
      dialogMessage('es-ES', 'switchEmptyReprompt', { agent: esFallback }),
    ).toBe('Por ejemplo: cambia a tu agente, o usa el proyecto backend.')
    expect(dialogMessage('en-US', 'welcome', { agent: 'Codex CLI' })).toContain(
      'tell Codex CLI to check the tests',
    )
    expect(
      dialogMessage('en-US', 'switchEmptyReprompt', { agent: 'Codex CLI' }),
    ).toBe('For example: switch to Codex CLI, or use the backend project.')
  })

  it.each([
    ['es-ES', 'es-ES'],
    ['es-MX', 'es-MX'],
    ['es-US', 'es-US'],
    ['en-US', 'en-US'],
    ['es-AR', 'es-ES'],
    ['es_MX', 'es-MX'],
    ['es_us', 'es-US'],
    ['en-GB', 'en-US'],
    ['fr-FR', 'en-US'],
    ['', 'en-US'],
  ] as const)(
    'maps %j to the supported speech language %s',
    (locale, expected) => {
      expect(speechLanguage(locale)).toBe(expected)
    },
  )
})

describe('message substitution hardening', () => {
  it.each(['foo$&bar', 'cost $$5', "tail $'", 'head $`'])(
    'inserts %j literally',
    (agent) => {
      expect(message('en-US', 'contextSwitched', { agent })).toBe(
        `Okay, I will use ${agent} from now on.`,
      )
    },
  )

  it('substitutes placeholders in a single pass', () => {
    expect(
      message('en-US', 'contextSwitchedWorkspace', {
        agent: '{workspace}',
        workspace: 'backend',
      }),
    ).toBe('Okay, I will use {workspace} in backend from now on.')
  })

  it('leaves unknown placeholders untouched', () => {
    expect(message('en-US', 'contextSwitched')).toBe(
      'Okay, I will use {agent} from now on.',
    )
    expect(message('en-US', 'contextSwitched', { other: 'x' })).toBe(
      'Okay, I will use {agent} from now on.',
    )
  })
})

describe('VoiceFormatter replacement hardening', () => {
  it('keeps dollar patterns in the catalog link label literal', () => {
    registerVoiceLocale('zzz', {
      formatter: { linkLabel: 'a $& link' },
    })

    const formatter = new VoiceFormatter()
    expect(
      formatter.formatForSpeech('See https://example.com', undefined, 'zzz'),
    ).toBe('See a $& link')
  })
})

describe('registerVoiceLocale hardening', () => {
  it.each(['   ', '-mx', 'e', 'es--mx', 'en-123456789', 'es_MX!'])(
    'rejects invalid locale tag %j',
    (locale) => {
      expect(() =>
        registerVoiceLocale(locale, { messages: { cancelDone: 'invalid' } }),
      ).toThrow(TypeError)
    },
  )

  it('keeps lookups forgiving for invalid tags', () => {
    expect(resolveVoiceCatalog('   ')).toBe(
      resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE),
    )
    expect(resolveVoiceCatalog('-mx')).toBe(
      resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE),
    )
    expect(getRegisteredLocales()).not.toContain('')
  })

  it('ignores explicit undefined overrides', () => {
    const registered = registerVoiceLocale('und', {
      messages: { cancelDone: undefined },
    } as unknown as PartialVoiceLocaleCatalog)

    expect(registered.messages.cancelDone).toBe(
      resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE).messages.cancelDone,
    )
  })

  it('deep-freezes catalogs before storing them', () => {
    const catalog = resolveVoiceCatalog('es-ES')
    expect(Object.isFrozen(catalog)).toBe(true)
    expect(Object.isFrozen(catalog.messages)).toBe(true)
    expect(Object.isFrozen(catalog.formatter)).toBe(true)
    expect(Object.isFrozen(catalog.dialog)).toBe(true)

    expect(() => {
      ;(catalog.messages as Record<string, string>).cancelDone = 'MUTATED'
    }).toThrow(TypeError)
    expect(resolveVoiceCatalog('es-ES').messages.cancelDone).toBe(
      'Vale, he cancelado la tarea.',
    )
  })

  it.each(['en', 'es'])(
    'deep-freezes every namespace of built-in locale %s',
    (locale) => {
      const catalog = resolveVoiceCatalog(locale)
      expect(Object.isFrozen(catalog)).toBe(true)
      expect(Object.isFrozen(catalog.messages)).toBe(true)
      expect(Object.isFrozen(catalog.formatter)).toBe(true)
      expect(Object.isFrozen(catalog.dialog)).toBe(true)
      expect(Object.isFrozen(catalog.routing)).toBe(true)
      expect(Object.isFrozen(catalog.routing.leadingNoise)).toBe(true)
      expect(Object.isFrozen(catalog.invocation)).toBe(true)
      expect(Object.isFrozen(catalog.invocation.reservedWords)).toBe(true)
    },
  )

  it('returns a frozen catalog from registerVoiceLocale', () => {
    const catalog = registerVoiceLocale('zzz', {
      messages: { cancelDone: 'Okay' },
    })

    expect(Object.isFrozen(catalog)).toBe(true)
    expect(Object.isFrozen(catalog.messages)).toBe(true)
    expect(Object.isFrozen(catalog.formatter)).toBe(true)
    expect(Object.isFrozen(catalog.dialog)).toBe(true)
  })
})

describe('catalog value validation', () => {
  it('rejects empty strings in VoiceLocaleCatalogSchema', () => {
    const catalog = structuredClone(
      resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE),
    )
    catalog.messages.cancelDone = ''
    expect(VoiceLocaleCatalogSchema.safeParse(catalog).success).toBe(false)
  })

  it('rejects missing keys in VoiceLocaleCatalogSchema', () => {
    const catalog = structuredClone(
      resolveVoiceCatalog(DEFAULT_FALLBACK_LOCALE),
    )
    delete (catalog.messages as Partial<typeof catalog.messages>).cancelDone
    expect(VoiceLocaleCatalogSchema.safeParse(catalog).success).toBe(false)
  })

  it('rejects empty overrides in registerVoiceLocale', () => {
    expect(() =>
      registerVoiceLocale('it', { messages: { cancelDone: '' } }),
    ).toThrow()
    expect(getRegisteredLocales()).not.toContain('it')
  })
})

describe('voice registry cleanup', () => {
  it('unregisters runtime locales but protects the reference locale', () => {
    registerVoiceLocale('zzz', { messages: { cancelDone: 'Temporary' } })
    expect(getRegisteredLocales()).toContain('zzz')

    expect(unregisterVoiceLocale('ZZZ')).toBe(true)
    expect(unregisterVoiceLocale('zzz')).toBe(false)
    expect(getRegisteredLocales()).not.toContain('zzz')

    expect(() => unregisterVoiceLocale('EN')).toThrow(TypeError)
    expect(getRegisteredLocales()).toContain('en')
    expect(getRegisteredLocales()).toEqual(expect.arrayContaining(['en', 'es']))
  })
})

describe('core build inputs', () => {
  it('keeps locale JSON files in the tsc include list', () => {
    const config = JSON.parse(
      readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8'),
    ) as { include?: string[] }

    expect(config.include).toContain('src/**/*.json')
  })
})
