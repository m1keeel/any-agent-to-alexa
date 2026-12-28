import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { LOCALE_MANIFEST } from '@any-agent-alexa/core'
import {
  buildSkillPackageFiles,
  validateSkillPackageFiles,
  type SkillPackageSettings,
} from '../src/index.js'

interface InteractionModel {
  interactionModel: {
    languageModel: {
      invocationName: string
      intents: Array<{
        name: string
        slots?: Array<{ name: string; type: string; samples?: string[] }>
        samples?: string[]
      }>
      types: Array<{
        name: string
        values: Array<{
          id?: string
          name: { value: string; synonyms?: string[] }
        }>
      }>
    }
  }
}

function readJson<T>(relative: string): T {
  return JSON.parse(
    readFileSync(
      new URL(`../skill-package/${relative}`, import.meta.url),
      'utf8',
    ),
  ) as T
}

describe('skill-package manifest', () => {
  it('declares the four locales, a valid category and the tunnel endpoint', () => {
    const manifest = readJson<Record<string, unknown>>('skill.json')
    expect(manifest['manifestVersion']).toBe('1.0')
    const publishing = manifest['publishingInformation'] as {
      locales: Record<string, unknown>
      category: string
    }
    expect(Object.keys(publishing.locales).sort()).toEqual([
      'en-US',
      'es-ES',
      'es-MX',
      'es-US',
    ])
    expect(publishing.category).toBe('ORGANIZERS_AND_ASSISTANTS')

    const apis = manifest['apis'] as {
      custom: { endpoint: { uri: string; sslCertificateType: string } }
    }
    expect(apis.custom.endpoint.uri).toBe(
      'https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa',
    )
    expect(apis.custom.endpoint.sslCertificateType).toBe('Wildcard')
  })
})

describe('skill-package category validation', () => {
  function settings(): SkillPackageSettings {
    return {
      enabledLocales: ['en-US'],
      defaultLocale: 'en-US',
      invocationNames: {},
      endpointUrl: 'https://voice.example.test/alexa',
    }
  }

  function withCategory(
    category: unknown,
    current: ReturnType<typeof buildSkillPackageFiles>,
  ): ReturnType<typeof buildSkillPackageFiles> {
    const manifest = JSON.parse(current.get('skill.json') ?? 'null') as {
      publishingInformation: Record<string, unknown>
    }
    manifest.publishingInformation['category'] = category
    current.set('skill.json', `${JSON.stringify(manifest, null, 2)}\n`)
    return current
  }

  it('accepts SMAPI-valid categories', () => {
    for (const category of [
      'ORGANIZERS_AND_ASSISTANTS',
      'NEWS',
      'SMART_HOME',
    ]) {
      const files = withCategory(category, buildSkillPackageFiles(settings()))
      expect(() => validateSkillPackageFiles(files, settings())).not.toThrow()
    }
  })

  it('rejects PRODUCTIVITY and other invalid categories', () => {
    for (const category of ['PRODUCTIVITY', 'NOT_A_REAL_CATEGORY', '', null]) {
      const files = withCategory(category, buildSkillPackageFiles(settings()))
      expect(() => validateSkillPackageFiles(files, settings())).toThrow(
        /category/i,
      )
    }
    const files = withCategory(
      'PRODUCTIVITY',
      buildSkillPackageFiles(settings()),
    )
    expect(() => validateSkillPackageFiles(files, settings())).toThrow(
      /publishingInformation\.category "PRODUCTIVITY"/,
    )
  })

  it('rejects missing and non-string categories', () => {
    const missing = withCategory(undefined, buildSkillPackageFiles(settings()))
    expect(() => validateSkillPackageFiles(missing, settings())).toThrow(
      /publishingInformation\.category \(missing\) is not a valid SMAPI skill category/,
    )
    const numeric = withCategory(42, buildSkillPackageFiles(settings()))
    expect(() => validateSkillPackageFiles(numeric, settings())).toThrow(
      /publishingInformation\.category 42 is not a valid SMAPI skill category/,
    )
  })
})

describe('skill-package sslCertificateType projection', () => {
  function settings(
    overrides: Partial<SkillPackageSettings> = {},
  ): SkillPackageSettings {
    return {
      enabledLocales: ['en-US'],
      defaultLocale: 'en-US',
      invocationNames: {},
      endpointUrl: 'https://voice.example.test/alexa',
      ...overrides,
    }
  }

  it('projects and validates both Wildcard and Trusted certificates', () => {
    for (const sslCertificateType of ['Wildcard', 'Trusted'] as const) {
      const files = buildSkillPackageFiles(settings({ sslCertificateType }))
      const manifest = JSON.parse(files.get('skill.json') ?? 'null') as {
        apis: { custom: { endpoint: { sslCertificateType: string } } }
      }
      expect(manifest.apis.custom.endpoint.sslCertificateType).toBe(
        sslCertificateType,
      )
      const validated = validateSkillPackageFiles(
        files,
        settings({ sslCertificateType }),
      )
      expect(validated.manifest).toMatchObject({
        apis: {
          custom: {
            endpoint: { sslCertificateType },
          },
        },
      })
    }
  })

  it('defaults to Wildcard and rejects mismatched or invalid values', () => {
    const files = buildSkillPackageFiles(settings())
    const manifest = JSON.parse(files.get('skill.json') ?? 'null') as {
      apis: { custom: { endpoint: { sslCertificateType: string } } }
    }
    expect(manifest.apis.custom.endpoint.sslCertificateType).toBe('Wildcard')

    manifest.apis.custom.endpoint.sslCertificateType = 'Trusted'
    files.set('skill.json', `${JSON.stringify(manifest, null, 2)}\n`)
    expect(() => validateSkillPackageFiles(files, settings())).toThrow(
      /sslCertificateType/i,
    )

    expect(() =>
      buildSkillPackageFiles(
        settings({
          sslCertificateType: 'Invalid' as unknown as NonNullable<
            SkillPackageSettings['sslCertificateType']
          >,
        }),
      ),
    ).toThrow(/sslCertificateType/i)
  })
})

describe.each(['es-ES', 'es-MX', 'es-US', 'en-US'])(
  'interaction model %s',
  (locale) => {
    const model = readJson<InteractionModel>(
      `interactionModels/custom/${locale}.json`,
    ).interactionModel.languageModel

    it('uses the expected invocation name and declares the custom slot types', () => {
      expect(model.invocationName).toBe(
        locale === 'en-US' ? 'my agent' : 'mi agente',
      )
      expect(model.types.map((type) => type.name)).toEqual([
        'AATA_CONTEXT_KIND',
        'AATA_TARGET_ENTITY',
      ])
      const contextKind = model.types.find(
        (type) => type.name === 'AATA_CONTEXT_KIND',
      )
      expect(contextKind?.values.map((value) => value.id)).toEqual([
        'agent',
        'workspace',
      ])
      expect(contextKind?.values[0]?.name.value).toBe(
        locale === 'en-US' ? 'agent' : 'agente',
      )
      expect(contextKind?.values[1]?.name.value).toBe(
        locale === 'en-US' ? 'project' : 'proyecto',
      )
      const targetEntity = model.types.find(
        (type) => type.name === 'AATA_TARGET_ENTITY',
      )
      expect(targetEntity?.values.map((value) => value.name.value)).toEqual([
        'claude',
        'backend',
        'default',
      ])
    })

    it('declares every custom and built-in intent', () => {
      const names = new Set(model.intents.map((intent) => intent.name))
      for (const name of [
        'AskAgentIntent',
        'SwitchContextIntent',
        'StartSwitchIntent',
        'SelectOptionIntent',
        'NewConversationIntent',
        'StatusIntent',
        'ResultIntent',
        'CancelIntent',
        'ConfirmPinIntent',
        'AMAZON.YesIntent',
        'AMAZON.NoIntent',
        'AMAZON.HelpIntent',
        'AMAZON.StopIntent',
        'AMAZON.CancelIntent',
        'AMAZON.FallbackIntent',
      ]) {
        expect(names.has(name), `missing ${name}`).toBe(true)
      }
    })

    it('has no slot-level samples anywhere (no dialog model)', () => {
      for (const intent of model.intents) {
        for (const slot of intent.slots ?? []) {
          expect(
            slot.samples,
            `${intent.name}.${slot.name} must not declare samples`,
          ).toBeUndefined()
        }
      }
    })

    it('declares single SearchQuery slots for open-ended intents', () => {
      const ask = model.intents.find(
        (intent) => intent.name === 'AskAgentIntent',
      )
      expect(ask?.slots).toEqual([
        { name: 'query', type: 'AMAZON.SearchQuery' },
      ])
      expect(ask?.samples?.length).toBeGreaterThan(0)

      const context = model.intents.find(
        (intent) => intent.name === 'SwitchContextIntent',
      )
      expect(context?.slots).toEqual([
        { name: 'target', type: 'AMAZON.SearchQuery' },
      ])
      expect(context?.samples?.length).toBeGreaterThan(0)
    })

    it('never combines AMAZON.SearchQuery with another slot in a sample', () => {
      for (const intent of model.intents) {
        const phraseSlots = (intent.slots ?? []).filter(
          (slot) => slot.type === 'AMAZON.SearchQuery',
        )
        if (phraseSlots.length === 0) {
          continue
        }
        expect(
          phraseSlots,
          `${intent.name} must have exactly one SearchQuery slot`,
        ).toHaveLength(1)
        expect(
          intent.slots,
          `${intent.name} must not mix SearchQuery with other slots`,
        ).toHaveLength(1)

        for (const sample of intent.samples ?? []) {
          const slotNames = [...sample.matchAll(/\{([^}]+)\}/g)].map(
            (match) => match[1],
          )
          expect(
            slotNames,
            `sample "${sample}" in "${intent.name}" mixes SearchQuery with another slot`,
          ).toEqual([phraseSlots[0]!.name])
        }
      }
    })

    it('wraps every AMAZON.SearchQuery sample in a carrier phrase', () => {
      for (const intent of model.intents) {
        const phraseSlots = (intent.slots ?? []).filter(
          (slot) => slot.type === 'AMAZON.SearchQuery',
        )
        if (phraseSlots.length === 0) {
          continue
        }
        const slotName = phraseSlots[0]!.name
        for (const sample of intent.samples ?? []) {
          expect(sample).toContain(`{${slotName}}`)
          const firstToken = sample.split(/\s+/)[0]
          expect(firstToken).not.toBe(`{${slotName}}`)
          const carrier = sample
            .replaceAll(`{${slotName}}`, ' ')
            .replace(/[^\p{L}\p{N}\s]/gu, ' ')
            .trim()
          expect(
            carrier.length,
            `sample "${sample}" has no carrier phrase`,
          ).toBeGreaterThan(0)
        }
      }
    })

    it('uses a four-digit PIN slot for ConfirmPinIntent', () => {
      const intent = model.intents.find(
        (entry) => entry.name === 'ConfirmPinIntent',
      )
      expect(intent?.slots).toEqual([
        { name: 'pin', type: 'AMAZON.FOUR_DIGIT_NUMBER' },
      ])
    })

    it('declares one-shot friendly status and result utterances', () => {
      const status = model.intents.find(
        (entry) => entry.name === 'StatusIntent',
      )
      const result = model.intents.find(
        (entry) => entry.name === 'ResultIntent',
      )
      expect(status?.samples).toContain(
        locale === 'en-US'
          ? 'what happened with the task'
          : 'qué pasó con la tarea',
      )
      expect(result?.samples).toContain(
        locale === 'en-US' ? 'what was the answer' : 'qué dijo',
      )
    })

    it('declares natural samples for NewConversationIntent', () => {
      const intent = model.intents.find(
        (entry) => entry.name === 'NewConversationIntent',
      )
      expect(intent?.slots).toBeUndefined()
      expect(intent?.samples).toHaveLength(4)
    })

    it('declares Yes/No built-in intents and non-empty custom samples', () => {
      const builtIn = new Set([
        'AMAZON.HelpIntent',
        'AMAZON.StopIntent',
        'AMAZON.CancelIntent',
        'AMAZON.FallbackIntent',
        'AMAZON.YesIntent',
        'AMAZON.NoIntent',
      ])
      for (const name of ['AMAZON.YesIntent', 'AMAZON.NoIntent']) {
        const intent = model.intents.find((entry) => entry.name === name)
        expect(intent?.samples).toEqual([])
      }
      for (const intent of model.intents) {
        if (builtIn.has(intent.name)) {
          continue
        }
        expect(
          intent.samples?.length ?? 0,
          `${intent.name} must have samples`,
        ).toBeGreaterThan(0)
      }
    })

    it('never duplicates an exact sample across intents', () => {
      const seen = new Map<string, string>()
      for (const intent of model.intents) {
        for (const sample of intent.samples ?? []) {
          expect(
            seen.get(sample),
            `duplicate sample "${sample}" in ${intent.name} and ${seen.get(sample) ?? ''}`,
          ).toBeUndefined()
          seen.set(sample, intent.name)
        }
      }
    })

    it('uses only non-semantic wrapper carriers for AskAgentIntent', () => {
      const ask = model.intents.find((entry) => entry.name === 'AskAgentIntent')
      expect(ask?.samples).toEqual(
        locale === 'en-US'
          ? [
              'ask {query}',
              'tell it to {query}',
              'tell me {query}',
              'can you {query}',
              'i want to {query}',
              'i need to {query}',
              'that {query}',
              'to {query}',
              'about {query}',
              'now {query}',
              'and {query}',
              'but {query}',
              'then {query}',
              'also {query}',
            ]
          : [
              'dile a {query}',
              'dile que {query}',
              'pregúntale a {query}',
              'pregunta {query}',
              'dime {query}',
              'consulta {query}',
              'puedes {query}',
              'quiero {query}',
              'necesito {query}',
              'que {query}',
              'con {query}',
              'sobre {query}',
              'ahora {query}',
              'y {query}',
              'pero {query}',
              'entonces {query}',
              'también {query}',
            ],
      )
    })

    it('reinforces SwitchContextIntent samples and declares guided switch intents', () => {
      const context = model.intents.find(
        (entry) => entry.name === 'SwitchContextIntent',
      )
      if (locale === 'en-US') {
        expect(context?.samples).toEqual(
          expect.arrayContaining([
            'switch to workspace {target}',
            'work on project {target}',
          ]),
        )
      } else {
        expect(context?.samples).toEqual(
          expect.arrayContaining([
            'cambia al workspace {target}',
            'cambia al repositorio {target}',
            'trabaja en el proyecto {target}',
            'utiliza el proyecto {target}',
            'utiliza el agente {target}',
            'quiero usar el proyecto {target}',
            'quiero usar el agente {target}',
            'selecciona el proyecto {target}',
            'selecciona el agente {target}',
            'abre el proyecto {target}',
            'trabaja con el proyecto {target}',
            'trabaja con el agente {target}',
            've al proyecto {target}',
          ]),
        )
        expect(context?.samples).not.toContain('usa {target}')
      }
      const startSwitch = model.intents.find(
        (entry) => entry.name === 'StartSwitchIntent',
      )
      expect(startSwitch?.slots).toEqual([
        { name: 'contextKind', type: 'AATA_CONTEXT_KIND' },
      ])
      expect(startSwitch?.samples).toEqual(
        expect.arrayContaining(
          locale === 'en-US'
            ? ['switch {contextKind}', 'list {contextKind}']
            : ['cambia de {contextKind}', 'lista de {contextKind}'],
        ),
      )
      const selectOption = model.intents.find(
        (entry) => entry.name === 'SelectOptionIntent',
      )
      expect(selectOption?.slots).toEqual([
        { name: 'optionNumber', type: 'AMAZON.NUMBER' },
        { name: 'targetEntity', type: 'AATA_TARGET_ENTITY' },
      ])
      expect(selectOption?.samples).toEqual(
        expect.arrayContaining(
          locale === 'en-US'
            ? ['{optionNumber}', '{targetEntity}']
            : ['{optionNumber}', '{targetEntity}', 'opción {optionNumber}'],
        ),
      )
    })

    it('keeps one-shot keep-waiting phrases on StatusIntent', () => {
      const status = model.intents.find(
        (entry) => entry.name === 'StatusIntent',
      )
      if (locale === 'en-US') {
        expect(status?.samples).toEqual(
          expect.arrayContaining([
            'keep waiting',
            'wait a bit',
            'wait',
            'check if it is done',
          ]),
        )
      } else {
        expect(status?.samples).toEqual(
          expect.arrayContaining([
            'sigue esperando',
            'espera un poco más',
            'espera',
            'revisa si ya terminó',
          ]),
        )
      }
    })

    it('declares explicit close samples on AMAZON.StopIntent', () => {
      const stop = model.intents.find(
        (entry) => entry.name === 'AMAZON.StopIntent',
      )
      expect(stop?.samples).toEqual(
        locale === 'en-US' ? ['close', 'exit'] : ['salir', 'cerrar'],
      )
    })
  },
)

const FORBIDDEN_ASK_PREFIXES = [
  'crea',
  'arregla',
  'busca',
  'explica',
  'explícame',
  'revisa',
  'haz',
  'sigue',
  'continúa',
  'qué',
  'cómo',
  'por qué',
  'cuál',
  'create',
  'fix',
  'find',
  'explain',
  'check',
  'do',
  'run',
  'continue',
  'what',
  'what is',
  'how',
  'why',
  'which',
] as const

describe('AskAgentIntent carrier prefix regression', () => {
  it.each(LOCALE_MANIFEST.map((entry) => entry.locale))(
    'never uses a semantic verb or interrogative prefix in %s',
    (locale) => {
      const model = readJson<InteractionModel>(
        `interactionModels/custom/${locale}.json`,
      ).interactionModel.languageModel
      const ask = model.intents.find((entry) => entry.name === 'AskAgentIntent')
      expect(ask?.samples?.length).toBeGreaterThan(0)
      for (const sample of ask?.samples ?? []) {
        const prefix = (sample.split('{query}')[0] ?? '').trim().toLowerCase()
        expect(
          prefix.length,
          `sample "${sample}" must have a carrier prefix`,
        ).toBeGreaterThan(0)
        for (const forbidden of FORBIDDEN_ASK_PREFIXES) {
          const hasForbiddenPrefix =
            prefix === forbidden || prefix.startsWith(`${forbidden} `)
          expect(
            hasForbiddenPrefix,
            `sample "${sample}" in ${locale} starts with forbidden semantic prefix "${forbidden}"`,
          ).toBe(false)
        }
      }
    },
  )
})

describe('shipped interaction model package validation', () => {
  it('validates all four locales through the skill package builder', () => {
    const settings: SkillPackageSettings = {
      enabledLocales: ['es-ES', 'es-MX', 'es-US', 'en-US'],
      defaultLocale: 'en-US',
      invocationNames: {},
      endpointUrl: 'https://voice.example.test/alexa',
    }
    const files = buildSkillPackageFiles(settings)
    expect(() => validateSkillPackageFiles(files, settings)).not.toThrow()
  })
})

describe('LOCALE_MANIFEST interaction models', () => {
  it.each(LOCALE_MANIFEST.map((entry) => entry.locale))(
    'ships an interaction model for manifest locale %s',
    (locale) => {
      const raw = readJson<InteractionModel>(
        `interactionModels/custom/${locale}.json`,
      )
      const names = new Set(
        raw.interactionModel.languageModel.intents.map((intent) => intent.name),
      )
      expect(names.has('AskAgentIntent')).toBe(true)
      expect(names.has('AMAZON.YesIntent')).toBe(true)
      expect(names.has('AMAZON.NoIntent')).toBe(true)
    },
  )
})
