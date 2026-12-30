import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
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

describe('standalone Bun binaries', () => {
  const CANONICAL_REPO = 'm1keeel/any-agent-to-alexa'
  const TARGET_ARCHIVES = [
    'aata-darwin-arm64.tar.gz',
    'aata-linux-x64.tar.gz',
    'aata-linux-arm64.tar.gz',
    'aata-windows-x64.zip',
  ] as const

  function readRootFile(relative: string): string {
    return readFileSync(new URL(relative, root), 'utf8')
  }

  it('exposes opt-in build:binary and verify:binary scripts without Bun in the standard gates', () => {
    const scripts = packageJson('').scripts as
      Record<string, unknown> | undefined
    expect(scripts?.['build:binary']).toBe('node scripts/build-binary.mjs')
    expect(scripts?.['verify:binary']).toBe('node scripts/verify-binary.mjs')
    for (const name of [
      'build',
      'test',
      'verify:packs',
      'format:check',
      'lint',
    ]) {
      const script = scripts?.[name]
      expect(typeof script, name).toBe('string')
      expect(String(script).toLowerCase(), name).not.toContain('bun')
    }
  })

  it('ships the build, verification, installer, and release workflow files', () => {
    const files = [
      'scripts/build-binary.mjs',
      'scripts/verify-binary.mjs',
      'scripts/install.sh',
      'scripts/install.ps1',
      '.github/workflows/release-binaries.yml',
    ]
    for (const file of files) {
      expect(existsSync(new URL(file, root)), file).toBe(true)
    }

    const buildScript = readRootFile('scripts/build-binary.mjs')
    for (const asset of [
      'packages/cli/package.json',
      'packages/bridge-server/package.json',
      'packages/drivers/package.json',
      'packages/alexa-skill/skill-package',
    ]) {
      expect(buildScript).toContain(asset)
    }
    expect(buildScript).toContain('--no-compile-autoload-dotenv')
    expect(buildScript).toContain('--no-compile-autoload-bunfig')
    expect(buildScript).toContain('--aot')
    expect(buildScript).toContain('--define')
    expect(buildScript).toContain('__AATA_STANDALONE_BINARY__=true')

    const verifyScript = readRootFile('scripts/verify-binary.mjs')
    expect(verifyScript).toContain('ANY_AGENT_ALEXA_CONFIG')
    expect(verifyScript).toContain(
      'ANY_AGENT_ALEXA_CONFIG=/nonexistent/should-not-autoload.json',
    )
    expect(verifyScript).toContain('should-not-autoload.json')
    expect(verifyScript).not.toContain('AATA_CONFIG')
    expect(verifyScript).toContain('skill-package')
    expect(verifyScript).toContain('/healthz')
    expect(verifyScript).toContain('/api/status')

    const installSh = readRootFile('scripts/install.sh')
    const installPs1 = readRootFile('scripts/install.ps1')
    expect(installSh).toContain(`#!/bin/sh`)
    expect(installSh).toContain(CANONICAL_REPO)
    expect(installSh).toContain('SHA256SUMS.txt')
    expect(installSh).toContain('curl -fsSL')
    expect(installSh).toContain('trap cleanup EXIT')
    expect(installSh).toContain("trap 'exit 130' INT")
    expect(installSh).toContain("trap 'exit 143' TERM")
    expect(installSh).toContain("tr '[:upper:]' '[:lower:]'")
    expect(installSh).toContain('STAGED_BINARY="$(mktemp ')
    expect(installSh).toContain('mv -f "${STAGED_BINARY}"')
    expect(installSh).not.toContain('.aata.tmp.$$')
    for (const target of ['darwin-arm64', 'linux-x64', 'linux-arm64']) {
      expect(installSh).toContain(target)
    }
    expect(installSh).toContain('npx aata-agents')
    expect(installSh).toContain('pnpm build:binary')

    expect(installPs1).toContain(CANONICAL_REPO)
    expect(installPs1).toContain('SHA256SUMS.txt')
    expect(installPs1).toContain('aata-windows-x64.zip')
    expect(installPs1).toContain('Get-FileHash -Algorithm SHA256')
    expect(installPs1).toContain('Expand-Archive')
    expect(installPs1).toContain('$LASTEXITCODE')
    expect(installPs1).toContain('Tls12')
    expect(installPs1).toContain('DoNotExpandEnvironmentNames')
    expect(installPs1).toContain('RegistryValueKind')
    expect(installPs1).toContain('ExpandEnvironmentVariables')
    expect(installPs1).toContain('SendMessageTimeout')
    expect(installPs1).toContain('0x001A')
    expect(installPs1).toContain('(?:(?<separator>[:=])(?<value>.*))?$')
    expect(installPs1).not.toContain('(?<separator>[:=])?(?<value>.*)$')
    expect(installPs1).toContain('$value.Length -eq 0')
    expect(installPs1).not.toContain("$argument.Contains(':')")
    expect(installPs1).toContain('Unknown parameter: $argument')
    expect(installPs1).toContain('$InvocationInfo.MyCommand.Path')
    expect(installPs1).toContain('$InvocationInfo.MyCommand.ScriptBlock')
    expect(installPs1).toContain(
      'param([object]$InvocationInfo, [object[]]$ScriptArguments)',
    )
    expect(installPs1).toContain('$MyInvocation $args')
    expect(installPs1).toContain('$broadcastStatus -eq [System.IntPtr]::Zero')
    expect(installPs1).not.toMatch(/^param\(/m)
    expect(installPs1).toContain('npx aata-agents')
    expect(installPs1).toContain('pnpm build:binary')

    const releaseWorkflow = readRootFile(
      '.github/workflows/release-binaries.yml',
    )
    expect(releaseWorkflow).toMatch(/permissions:\s*\n\s*contents:\s*read/)
    expect(releaseWorkflow).toContain('fail-fast: false')
    expect(releaseWorkflow).toContain('workflow_dispatch')
    for (const archive of TARGET_ARCHIVES) {
      expect(releaseWorkflow).toContain(archive)
    }
    for (const target of [
      'darwin-arm64',
      'linux-x64',
      'linux-arm64',
      'windows-x64',
    ]) {
      expect(releaseWorkflow).toContain(target)
    }
    for (const runner of [
      'macos-latest',
      'ubuntu-latest',
      'ubuntu-24.04-arm',
      'windows-latest',
    ]) {
      expect(releaseWorkflow).toContain(runner)
    }
    expect(releaseWorkflow).toContain('bun-version: 1.5.x')
    expect(releaseWorkflow).toContain('SHA256SUMS.txt')
    expect(releaseWorkflow).toContain('contents: write')
    expect(releaseWorkflow).toContain('EVENT_NAME: ${{ github.event_name }}')
    expect(releaseWorkflow).toContain('REF_NAME: ${{ github.ref_name }}')
    expect(releaseWorkflow).toContain('INPUT_TAG: ${{ inputs.tag }}')
    const resolveTagStart = releaseWorkflow.indexOf(
      '- name: Resolve release tag',
    )
    const resolveTagEnd = releaseWorkflow.indexOf(
      '- name: Download binary archives',
    )
    expect(resolveTagStart).toBeGreaterThan(-1)
    expect(resolveTagEnd).toBeGreaterThan(resolveTagStart)
    const resolveTagStep = releaseWorkflow.slice(resolveTagStart, resolveTagEnd)
    expect(resolveTagStep).toContain('env:')
    const resolveTagRunIndex = resolveTagStep.indexOf('run: |')
    expect(resolveTagRunIndex).toBeGreaterThan(-1)
    const resolveTagRun = resolveTagStep.slice(resolveTagRunIndex)
    expect(resolveTagRun).not.toContain('${{')
    expect(resolveTagRun).toContain('-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*')
    expect(resolveTagRun).toContain('\\+[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*')
    expect(releaseWorkflow).toContain('gh release upload')
    expect(releaseWorkflow).toContain('gh release create')

    const ciWorkflow = readRootFile('.github/workflows/ci.yml')
    expect(ciWorkflow).toMatch(/permissions:\s*\n\s*contents:\s*read/)
    expect(ciWorkflow).toContain('bun-binary-smoke')
    expect(ciWorkflow).toContain('bun-version: 1.5.x')
    expect(ciWorkflow).toContain('pnpm build:binary')
    expect(ciWorkflow).toContain('pnpm verify:binary')
  })

  it.skipIf(process.platform === 'win32')(
    'syntax-checks scripts/install.sh and keeps it executable',
    () => {
      const scriptPath = new URL('scripts/install.sh', root)
      const result = spawnSync('sh', ['-n', fileURLToPath(scriptPath)], {
        cwd: fileURLToPath(root),
        encoding: 'utf8',
      })
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
      expect(statSync(scriptPath).mode & 0o111).not.toBe(0)
    },
  )
})
