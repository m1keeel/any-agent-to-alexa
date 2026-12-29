import { readFileSync } from 'node:fs'
import { relative as pathRelative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CLI_VERSION } from '../src/index.js'
import { PACKAGE_VERSION as BRIDGE_SERVER_PACKAGE_VERSION } from '../../bridge-server/src/version.js'
import { PACKAGE_VERSION as DRIVERS_PACKAGE_VERSION } from '../../drivers/src/version.js'

const root = new URL('../../../', import.meta.url)
const PUBLISHED_PACKAGES = [
  'packages/core',
  'packages/drivers',
  'packages/alexa-skill',
  'packages/bridge-server',
  'packages/cli',
] as const
const GITHUB_URL = 'https://github.com/m1keeel/any-agent-to-alexa'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function packageJson(relative: string): Record<string, unknown> {
  const suffix = relative === '' ? 'package.json' : `${relative}/package.json`
  return JSON.parse(readFileSync(new URL(suffix, root), 'utf8')) as Record<
    string,
    unknown
  >
}

describe('publish metadata', () => {
  it('keeps the root private and publishes the runtime packages publicly', () => {
    expect(packageJson('')).toMatchObject({ private: true })
    for (const relative of PUBLISHED_PACKAGES) {
      expect(packageJson(relative).publishConfig, relative).toEqual({
        access: 'public',
      })
    }
  })

  it('exposes the aata-agents package with both bins', () => {
    const cli = packageJson('packages/cli')
    expect(cli.name).toBe('aata-agents')
    expect(cli.bin).toEqual({
      aata: './dist/index.js',
      'aata-agents': './dist/index.js',
    })
    expect(cli.bin).not.toHaveProperty('any-agent-alexa')
  })

  it('keeps alexa-skill templates in the publish file list', () => {
    expect(packageJson('packages/alexa-skill').files).toEqual([
      'dist',
      'skill-package',
    ])
  })

  it('declares complete npm metadata on all published packages', () => {
    for (const relative of PUBLISHED_PACKAGES) {
      const pkg = packageJson(relative)
      expect(pkg.license, relative).toBe('MIT')
      expect(typeof pkg.author, relative).toBe('string')
      expect(
        typeof pkg.author === 'string' ? pkg.author.trim().length : 0,
        relative,
      ).toBeGreaterThan(0)
      expect(Array.isArray(pkg.keywords), relative).toBe(true)
      const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : []
      expect(keywords.length, relative).toBeGreaterThan(0)
      for (const keyword of keywords) {
        expect(typeof keyword, relative).toBe('string')
        expect(
          typeof keyword === 'string' ? keyword.trim().length : 0,
          relative,
        ).toBeGreaterThan(0)
      }
      expect(pkg.homepage, relative).toBe(`${GITHUB_URL}#readme`)
      expect(pkg.bugs, relative).toEqual({ url: `${GITHUB_URL}/issues` })
      expect(pkg.repository, relative).toEqual({
        type: 'git',
        url: `git+${GITHUB_URL}.git`,
        directory: relative,
      })
      expect(pkg.engines, relative).toEqual({ node: '>=22.13.0' })
    }
  })

  it('shares one semver across the root, packages, and CLI_VERSION', () => {
    const rootVersion = packageJson('').version
    expect(typeof rootVersion).toBe('string')
    expect(rootVersion).toMatch(
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    )
    expect(CLI_VERSION).toBe(rootVersion)
    for (const relative of PUBLISHED_PACKAGES) {
      expect(packageJson(relative).version, relative).toBe(rootVersion)
    }
  })

  it('reads runtime package versions from each package manifest', () => {
    expect(CLI_VERSION).toBe(packageJson('packages/cli').version)
    expect(BRIDGE_SERVER_PACKAGE_VERSION).toBe(
      packageJson('packages/bridge-server').version,
    )
    expect(DRIVERS_PACKAGE_VERSION).toBe(
      packageJson('packages/drivers').version,
    )
  })
})

describe('packaging files', () => {
  it('ships the root MIT license in every published package', () => {
    const rootLicense = readFileSync(new URL('LICENSE', root))
    expect(rootLicense.length).toBeGreaterThan(0)
    for (const relative of PUBLISHED_PACKAGES) {
      const license = readFileSync(new URL(`${relative}/LICENSE`, root))
      expect(license.equals(rootLicense), relative).toBe(true)
    }
  })

  it('ships a non-empty README in every published package', () => {
    for (const relative of PUBLISHED_PACKAGES) {
      const readme = readFileSync(
        new URL(`${relative}/README.md`, root),
        'utf8',
      )
      expect(readme.trim().length, relative).toBeGreaterThan(0)
    }
  })

  it('keeps the duplicated alexacli test fixture byte-identical', () => {
    const cliFixture = readFileSync(
      new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
      'utf8',
    )
    const coreFixture = readFileSync(
      new URL('../../core/test/fixtures/alexacli-mock.mjs', import.meta.url),
      'utf8',
    )
    expect(cliFixture).toBe(coreFixture)
  })
})

describe('build configuration', () => {
  it('disables source maps and keeps build info outside dist for every package', () => {
    for (const relative of PUBLISHED_PACKAGES) {
      const tsconfigBuild = JSON.parse(
        readFileSync(new URL(`${relative}/tsconfig.build.json`, root), 'utf8'),
      ) as {
        compilerOptions?: {
          sourceMap?: unknown
          declarationMap?: unknown
          tsBuildInfoFile?: unknown
        }
      }
      const options = tsconfigBuild.compilerOptions
      expect(options?.sourceMap, relative).toBe(false)
      expect(options?.declarationMap, relative).toBe(false)
      expect(typeof options?.tsBuildInfoFile, relative).toBe('string')
      if (typeof options?.tsBuildInfoFile === 'string') {
        const packageDir = fileURLToPath(new URL(`${relative}/`, root))
        const resolved = resolve(packageDir, options.tsBuildInfoFile)
        const relativeToPackage = pathRelative(packageDir, resolved)
        const segments = relativeToPackage.split(sep)
        expect(relativeToPackage, relative).toBe('tsconfig.build.tsbuildinfo')
        expect(segments, relative).not.toContain('dist')
        expect(segments, relative).not.toContain('..')
      }
    }
  })

  it('cleans build outputs without relying on an unexpanded buildinfo glob', () => {
    const scripts = packageJson('').scripts as
      Record<string, unknown> | undefined
    expect(typeof scripts?.clean).toBe('string')
    if (typeof scripts?.clean === 'string') {
      expect(scripts.clean).toContain('tsc -b --clean')
      expect(scripts.clean).not.toContain('*.tsbuildinfo')
    }
  })

  it('does not hardcode runtime package version literals in sources', () => {
    const rootVersion = packageJson('').version
    expect(typeof rootVersion).toBe('string')
    const versionLiteral = new RegExp(
      `['"\`]${escapeRegExp(String(rootVersion))}['"\`]`,
    )
    const files: ReadonlyArray<readonly [string, string]> = [
      ['packages/bridge-server/src/app.ts', 'PACKAGE_VERSION'],
      ['packages/bridge-server/src/pairing.ts', 'PACKAGE_VERSION'],
      ['packages/drivers/src/acp/index.ts', 'PACKAGE_VERSION'],
      ['packages/drivers/src/acp/handshake.ts', 'PACKAGE_VERSION'],
      ['packages/cli/src/index.ts', 'readPackageVersion'],
    ]
    for (const [file, helper] of files) {
      const source = readFileSync(new URL(file, root), 'utf8')
      expect(source, file).not.toMatch(versionLiteral)
      expect(source, file).toContain(helper)
    }
  })
})
