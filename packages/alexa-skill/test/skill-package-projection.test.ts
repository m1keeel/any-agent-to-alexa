import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
  SkillPackageProjector,
  buildSkillPackageFiles,
  getSkillPackageDir,
  validateSkillPackageFiles,
  type SkillPackageSettings,
} from '../src/index.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-projection-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function settings(
  overrides: Partial<SkillPackageSettings> = {},
): SkillPackageSettings {
  return {
    enabledLocales: ['es-ES'],
    defaultLocale: 'es-ES',
    invocationNames: {},
    ...overrides,
  }
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

describe('SkillPackageProjector', () => {
  it('projects only enabled locales and preserves unrelated manifest fields', () => {
    const files = buildSkillPackageFiles(
      settings({ enabledLocales: ['es-ES', 'en-US'], defaultLocale: 'es-ES' }),
    )
    expect([...files.keys()].sort()).toEqual([
      'interactionModels/custom/en-US.json',
      'interactionModels/custom/es-ES.json',
      'skill.json',
    ])
    const manifest = JSON.parse(files.get('skill.json')!) as Record<
      string,
      unknown
    >
    const publishing = manifest['publishingInformation'] as Record<
      string,
      unknown
    >
    expect(Object.keys(publishing['locales'] as object).sort()).toEqual([
      'en-US',
      'es-ES',
    ])
    expect(publishing['category']).toBe('ORGANIZERS_AND_ASSISTANTS')
    expect(publishing['testingInstructions']).toContain(
      'Alexa Developer Console',
    )
    expect(manifest['manifestVersion']).toBe('1.0')
  })

  it('sets invocation names and localizes the first example phrase', () => {
    const files = buildSkillPackageFiles(
      settings({
        enabledLocales: ['es-ES', 'en-US'],
        defaultLocale: 'en-US',
        invocationNames: {
          'en-US': 'my coding agent',
          'es-ES': 'mi equipo de codigo',
        },
      }),
    )
    const manifest = JSON.parse(files.get('skill.json')!) as {
      publishingInformation: {
        locales: Record<string, { examplePhrases: string[] }>
      }
    }
    expect(
      manifest.publishingInformation.locales['en-US']!.examplePhrases,
    ).toEqual([
      'Alexa, open my coding agent',
      'tell Claude to check the tests',
      'how is the task going',
    ])
    expect(
      manifest.publishingInformation.locales['es-ES']!.examplePhrases[0],
    ).toBe('Alexa, abre mi equipo de codigo')
    const enModel = JSON.parse(
      files.get('interactionModels/custom/en-US.json')!,
    ) as {
      interactionModel: { languageModel: { invocationName: string } }
    }
    expect(enModel.interactionModel.languageModel.invocationName).toBe(
      'my coding agent',
    )
  })

  it('substitutes the endpoint and keeps the placeholder when unknown', () => {
    const withEndpoint = buildSkillPackageFiles(
      settings({ endpointUrl: 'https://voice.example.test/alexa' }),
    )
    const manifest = JSON.parse(withEndpoint.get('skill.json')!) as {
      apis: { custom: { endpoint: { uri: string } } }
    }
    expect(manifest.apis.custom.endpoint.uri).toBe(
      'https://voice.example.test/alexa',
    )

    const placeholder = buildSkillPackageFiles(settings())
    const placeholderManifest = JSON.parse(placeholder.get('skill.json')!) as {
      apis: { custom: { endpoint: { uri: string } } }
    }
    expect(placeholderManifest.apis.custom.endpoint.uri).toBe(
      SKILL_PACKAGE_ENDPOINT_PLACEHOLDER,
    )
  })

  it('writes a managed package and removes stale locale models', () => {
    const dir = tempDir()
    const output = join(dir, 'skill-package')
    const first = new SkillPackageProjector({
      settings: settings({
        enabledLocales: ['es-ES', 'en-US'],
        defaultLocale: 'es-ES',
      }),
      outputDir: output,
    })
    first.write()
    expect(
      existsSync(join(output, 'interactionModels', 'custom', 'es-ES.json')),
    ).toBe(true)
    expect(
      existsSync(join(output, 'interactionModels', 'custom', 'en-US.json')),
    ).toBe(true)

    const second = new SkillPackageProjector({
      settings: settings({ enabledLocales: ['en-US'], defaultLocale: 'en-US' }),
      outputDir: output,
    })
    second.write()
    expect(
      existsSync(join(output, 'interactionModels', 'custom', 'es-ES.json')),
    ).toBe(false)
    expect(
      existsSync(join(output, 'interactionModels', 'custom', 'en-US.json')),
    ).toBe(true)
    const manifest = readJson(join(output, 'skill.json')) as {
      publishingInformation: { locales: Record<string, unknown> }
    }
    expect(Object.keys(manifest.publishingInformation.locales)).toEqual([
      'en-US',
    ])
  })

  it('fails verification for a malformed generated interaction model', () => {
    const files = buildSkillPackageFiles(settings())
    const model = JSON.parse(
      files.get('interactionModels/custom/es-ES.json')!,
    ) as {
      interactionModel: { languageModel: Record<string, unknown> }
    }
    model.interactionModel.languageModel['intents'] = []
    files.set(
      'interactionModels/custom/es-ES.json',
      `${JSON.stringify(model, null, 2)}\n`,
    )
    expect(() => validateSkillPackageFiles(files, settings())).toThrow(
      /intents/i,
    )
  })

  it('refuses to overwrite the immutable bundled templates', () => {
    const bundled = getSkillPackageDir()
    const projector = new SkillPackageProjector({
      settings: settings(),
      outputDir: bundled,
      templateDir: bundled,
    })
    expect(() => projector.write()).toThrow(/bundled skill-package/i)
  })

  it('rejects invalid endpoint URLs', () => {
    for (const endpointUrl of [
      'http://voice.example.test/alexa',
      'https://user:pass@voice.example.test/alexa',
      'https://voice.example.test/alexa?query=1',
      'https://voice.example.test/other',
    ]) {
      expect(() => buildSkillPackageFiles(settings({ endpointUrl }))).toThrow(
        /endpointUrl/i,
      )
    }
  })

  it('rejects invalid settings and stale generated files', () => {
    expect(() =>
      buildSkillPackageFiles(
        settings({
          enabledLocales: ['es-ES', 'es-ES'],
          defaultLocale: 'es-ES',
        }),
      ),
    ).toThrow(/duplicates/i)
    expect(() =>
      buildSkillPackageFiles(
        settings({
          enabledLocales: ['en-US'],
          defaultLocale: 'en-US',
          invocationNames: { 'es-ES': 'mi agente' },
        }),
      ),
    ).toThrow(/disabled locale/i)

    const files = buildSkillPackageFiles(settings())
    files.set('interactionModels/custom/en-US.json', '{}\n')
    expect(() => validateSkillPackageFiles(files, settings())).toThrow(
      /Unexpected generated/i,
    )
  })

  it('rejects an invalid manifest category during projection', () => {
    const dir = tempDir()
    const templateDir = join(dir, 'template')
    cpSync(getSkillPackageDir(), templateDir, { recursive: true })
    const manifestPath = join(templateDir, 'skill.json')
    const manifest = readJson(manifestPath) as {
      publishingInformation: Record<string, unknown>
    }
    manifest.publishingInformation['category'] = 'PRODUCTIVITY'
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    expect(() => buildSkillPackageFiles(settings(), templateDir)).toThrow(
      /category.*PRODUCTIVITY/i,
    )
  })

  it('validates every JSON model structurally', () => {
    const files = buildSkillPackageFiles(
      settings({
        enabledLocales: ['es-ES', 'es-MX', 'es-US', 'en-US'],
        defaultLocale: 'en-US',
      }),
    )
    const validated = validateSkillPackageFiles(
      files,
      settings({
        enabledLocales: ['es-ES', 'es-MX', 'es-US', 'en-US'],
        defaultLocale: 'en-US',
      }),
    )
    expect(validated.models.size).toBe(4)
  })
})
