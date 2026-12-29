#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const TAR_TIMEOUT_MS = 10_000
const CLI_TIMEOUT_MS = 10_000
const PACK_TIMEOUT_MS = 120_000
const PUBLISHED_PACKAGE_NAMES = [
  '@any-agent-alexa/core',
  '@any-agent-alexa/drivers',
  '@any-agent-alexa/alexa-skill',
  '@any-agent-alexa/bridge-server',
  'aata-agents',
]
const REQUIRED_FILES = [
  'package/package.json',
  'package/LICENSE',
  'package/README.md',
  'package/dist/index.js',
  'package/dist/index.d.ts',
]
const CORE_FILES = [
  'package/dist/voice/locales-manifest.json',
  'package/dist/voice/locales/en.json',
  'package/dist/voice/locales/es.json',
]
const ALEXA_SKILL_FILES = [
  'package/skill-package/skill.json',
  ...['en-US', 'es-ES', 'es-MX', 'es-US'].map(
    (locale) => `package/skill-package/interactionModels/custom/${locale}.json`,
  ),
]
const TAR_TIMESTAMP_PATTERN =
  /(?:\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?|[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}(?::\d{2})?|\d{4}))\s+(.*)$/

function describeError(error, timeoutMs) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const stderr =
    error.stderr === undefined || error.stderr === null
      ? ''
      : String(error.stderr).trim()
  const message =
    stderr.length > 0 ? `${error.message}\n${stderr}` : error.message
  if (error.code === 'ETIMEDOUT') {
    return timeoutMs === undefined
      ? `timed out: ${message}`
      : `timed out after ${timeoutMs}ms: ${message}`
  }
  return message
}

function normalizeEntry(entry) {
  return entry.trim().replace(/^\.\//, '')
}

function tarOptions(encoding) {
  return {
    cwd: root,
    ...(encoding === undefined ? {} : { encoding }),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    timeout: TAR_TIMEOUT_MS,
  }
}

function extractTarballFile(tgzPath, entry) {
  return execFileSync('tar', ['-xOzf', tgzPath, entry], tarOptions('utf8'))
}

function listTarballEntries(tgzPath) {
  return execFileSync('tar', ['-tzf', tgzPath], tarOptions('utf8'))
    .split('\n')
    .map(normalizeEntry)
    .filter((entry) => entry.length > 0)
}

function listTarballEntriesVerbose(tgzPath) {
  return execFileSync('tar', ['-tvzf', tgzPath], tarOptions('utf8'))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function parseVerboseEntry(line) {
  const modeMatch = /^(\S{10})\S?\s+(.*)$/.exec(line)
  if (modeMatch === null) {
    return undefined
  }
  const mode = modeMatch[1] ?? ''
  const listing = modeMatch[2] ?? ''
  const timestampMatch = TAR_TIMESTAMP_PATTERN.exec(listing)
  if (timestampMatch === null) {
    return undefined
  }
  let entry = timestampMatch[1] ?? ''
  if (
    (mode.startsWith('l') || mode.startsWith('h')) &&
    entry.includes(' -> ')
  ) {
    entry = entry.slice(0, entry.indexOf(' -> '))
  }
  return { mode, entry: normalizeEntry(entry) }
}

function findExecutableEntries(verboseLines) {
  const executable = new Set()
  for (const line of verboseLines) {
    const parsed = parseVerboseEntry(line)
    if (
      parsed === undefined ||
      parsed.mode[0] !== '-' ||
      parsed.mode[3] !== 'x'
    ) {
      continue
    }
    executable.add(parsed.entry)
  }
  return executable
}

function checkWorkspaceProtocols(name, manifest, errors) {
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const dependencies = manifest[field]
    if (dependencies === undefined || dependencies === null) {
      continue
    }
    if (typeof dependencies !== 'object' || Array.isArray(dependencies)) {
      errors.push(`${name}: ${field} must be an object`)
      continue
    }
    for (const [dependency, spec] of Object.entries(dependencies)) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) {
        errors.push(
          `${name}: ${field}.${dependency} uses unresolved protocol ${spec}`,
        )
      }
    }
  }
}

function requireEntries(name, entrySet, required, errors) {
  for (const entry of required) {
    if (!entrySet.has(entry)) {
      errors.push(`${name}: missing required file ${entry}`)
    }
  }
}

function verifyCliTarball(
  name,
  tgzPath,
  manifest,
  entrySet,
  verboseLines,
  errors,
) {
  const bin = manifest.bin
  const declaresBothBins =
    bin !== null &&
    typeof bin === 'object' &&
    !Array.isArray(bin) &&
    typeof bin.aata === 'string' &&
    typeof bin['aata-agents'] === 'string'
  if (!declaresBothBins) {
    errors.push(`${name}: bin must declare both aata and aata-agents`)
  }
  if (!entrySet.has('package/dist/index.js')) {
    return
  }
  try {
    const cliEntry = extractTarballFile(tgzPath, 'package/dist/index.js')
    if (!cliEntry.startsWith('#!/usr/bin/env node\n')) {
      errors.push(
        `${name}: package/dist/index.js first line must be exactly #!/usr/bin/env node`,
      )
    }
  } catch (error) {
    errors.push(
      `${name}: unable to read package/dist/index.js (${describeError(error, TAR_TIMEOUT_MS)})`,
    )
  }
  const executableEntries = findExecutableEntries(verboseLines)
  if (!executableEntries.has('package/dist/index.js')) {
    errors.push(
      `${name}: package/dist/index.js is missing executable permission bits`,
    )
  }
}

function verifyTarball(tgzPath, errors) {
  const fileName = basename(tgzPath)
  let manifest
  try {
    const parsed = JSON.parse(
      extractTarballFile(tgzPath, 'package/package.json'),
    )
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      errors.push(`${fileName}: package/package.json must be a JSON object`)
    } else if (
      typeof parsed.name !== 'string' ||
      parsed.name.trim().length === 0
    ) {
      errors.push(
        `${fileName}: package/package.json must declare a non-empty string name`,
      )
    } else {
      manifest = parsed
    }
  } catch (error) {
    errors.push(
      `${fileName}: unable to read package/package.json (${describeError(error, TAR_TIMEOUT_MS)})`,
    )
  }
  const manifestValid = manifest !== undefined
  const name = manifestValid ? manifest.name : fileName

  let entries
  let verboseLines
  try {
    entries = listTarballEntries(tgzPath)
    verboseLines = listTarballEntriesVerbose(tgzPath)
  } catch (error) {
    errors.push(
      `${name}: unable to list tarball contents (${describeError(error, TAR_TIMEOUT_MS)})`,
    )
    return manifestValid ? name : undefined
  }
  const entrySet = new Set(entries)

  requireEntries(name, entrySet, REQUIRED_FILES, errors)

  const forbiddenEntries = entries.filter(
    (entry) =>
      entry.endsWith('.tsbuildinfo') ||
      entry.endsWith('.js.map') ||
      entry.endsWith('.d.ts.map'),
  )
  if (forbiddenEntries.length > 0) {
    errors.push(
      `${name}: contains forbidden build artifacts or source maps: ${forbiddenEntries.join(', ')}`,
    )
  }

  if (manifestValid) {
    checkWorkspaceProtocols(name, manifest, errors)
    if (name === 'aata-agents') {
      verifyCliTarball(name, tgzPath, manifest, entrySet, verboseLines, errors)
    } else if (name === '@any-agent-alexa/core') {
      requireEntries(name, entrySet, CORE_FILES, errors)
    } else if (name === '@any-agent-alexa/alexa-skill') {
      requireEntries(name, entrySet, ALEXA_SKILL_FILES, errors)
    }
  }

  return manifestValid ? name : undefined
}

function verifyBuiltCli(errors) {
  const cliPackage = JSON.parse(
    readFileSync(join(root, 'packages/cli/package.json'), 'utf8'),
  )
  const cliOptions = {
    cwd: root,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    timeout: CLI_TIMEOUT_MS,
  }
  try {
    const output = execFileSync(
      process.execPath,
      ['packages/cli/dist/index.js', '--version'],
      { ...cliOptions, encoding: 'utf8' },
    ).trim()
    if (output !== cliPackage.version) {
      errors.push(
        `built CLI --version printed ${JSON.stringify(output)}, expected ${JSON.stringify(cliPackage.version)}`,
      )
    }
  } catch (error) {
    errors.push(
      `built CLI --version failed: ${describeError(error, CLI_TIMEOUT_MS)}`,
    )
  }
  try {
    execFileSync(
      process.execPath,
      ['packages/cli/dist/index.js', '--help'],
      cliOptions,
    )
  } catch (error) {
    errors.push(
      `built CLI --help failed: ${describeError(error, CLI_TIMEOUT_MS)}`,
    )
  }
}

const errors = []
const verifiedTarballs = []
let tempRoot
try {
  tempRoot = mkdtempSync(join(tmpdir(), 'aata-pack-verify-'))
  const packDir = join(tempRoot, 'packs')
  mkdirSync(packDir, { recursive: true })
  let packSucceeded = true
  try {
    execFileSync(
      'pnpm',
      ['--filter', './packages/*', 'pack', '--pack-destination', packDir],
      {
        cwd: root,
        stdio: 'pipe',
        shell: false,
        timeout: PACK_TIMEOUT_MS,
      },
    )
  } catch (error) {
    packSucceeded = false
    errors.push(`pnpm pack failed: ${describeError(error, PACK_TIMEOUT_MS)}`)
  }

  if (packSucceeded) {
    const tgzFiles = readdirSync(packDir)
      .filter((entry) => entry.endsWith('.tgz'))
      .sort()
    if (tgzFiles.length !== PUBLISHED_PACKAGE_NAMES.length) {
      errors.push(
        `expected exactly ${PUBLISHED_PACKAGE_NAMES.length} package tarballs, found ${tgzFiles.length}: ${tgzFiles.join(', ') || '(none)'}`,
      )
    }

    const seenNames = new Set()
    for (const tgzFile of tgzFiles) {
      try {
        const name = verifyTarball(join(packDir, tgzFile), errors)
        if (name !== undefined) {
          seenNames.add(name)
          verifiedTarballs.push(`${tgzFile} (${name})`)
        }
      } catch (error) {
        errors.push(`${tgzFile}: verification failed (${describeError(error)})`)
      }
    }
    for (const expected of PUBLISHED_PACKAGE_NAMES) {
      if (!seenNames.has(expected)) {
        errors.push(`missing tarball for published package ${expected}`)
      }
    }
    for (const name of seenNames) {
      if (!PUBLISHED_PACKAGE_NAMES.includes(name)) {
        errors.push(`unexpected package tarball ${name}`)
      }
    }
  }

  verifyBuiltCli(errors)
} catch (error) {
  errors.push(`pack verification failed: ${describeError(error)}`)
} finally {
  if (tempRoot !== undefined) {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

if (errors.length > 0) {
  console.error('Pack verification failed:')
  for (const error of errors) {
    console.error(`- ${error}`)
  }
  process.exitCode = 1
} else {
  console.log(`Verified ${verifiedTarballs.length} package tarballs:`)
  for (const tarball of verifiedTarballs) {
    console.log(`- ${tarball}`)
  }
  console.log('Built CLI smoke check passed (--version and --help).')
}
