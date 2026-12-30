#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const ENTRYPOINT = 'packages/cli/src/index.ts'
const EMBEDDED_ASSETS = [
  'packages/cli/package.json',
  'packages/bridge-server/package.json',
  'packages/drivers/package.json',
  'packages/alexa-skill/skill-package',
]
const MINIMUM_BUN = { major: 1, minor: 5, patch: 0 }
const BUN_VERSION_TIMEOUT_MS = 10_000
const BUILD_TIMEOUT_MS = 300_000

const USAGE = `Usage: node scripts/build-binary.mjs [options]

Options:
  --outfile <path>   Output binary path (default: artifacts/binaries/aata[.exe])
  --trim             Enable experimental Bun --trim flag (default: false)
  --bun <path>       Path to bun executable (default: "bun")
  --help             Print usage and exit 0
`

function parseArgs(argv) {
  const options = { help: false, outfile: undefined, trim: false, bun: 'bun' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--trim') {
      options.trim = true
      continue
    }
    if (arg === '--outfile') {
      const value = argv[index + 1]
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        throw new Error('--outfile requires a path')
      }
      options.outfile = value
      index += 1
      continue
    }
    if (arg.startsWith('--outfile=')) {
      const value = arg.slice('--outfile='.length)
      if (value.length === 0) {
        throw new Error('--outfile requires a path')
      }
      options.outfile = value
      continue
    }
    if (arg === '--bun') {
      const value = argv[index + 1]
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        throw new Error('--bun requires a path')
      }
      options.bun = value
      index += 1
      continue
    }
    if (arg.startsWith('--bun=')) {
      const value = arg.slice('--bun='.length)
      if (value.length === 0) {
        throw new Error('--bun requires a path')
      }
      options.bun = value
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

function describeError(error) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const stderr =
    error.stderr === undefined || error.stderr === null
      ? ''
      : String(error.stderr).trim()
  return stderr.length > 0 ? `${error.message}\n${stderr}` : error.message
}

function defaultOutfile() {
  const binaryName = process.platform === 'win32' ? 'aata.exe' : 'aata'
  return resolve(root, 'artifacts', 'binaries', binaryName)
}

function parseBunVersion(output) {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      output.trim(),
    )
  if (match === null) {
    return undefined
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function meetsMinimumBunVersion(version) {
  if (version.major !== MINIMUM_BUN.major) {
    return version.major > MINIMUM_BUN.major
  }
  if (version.minor !== MINIMUM_BUN.minor) {
    return version.minor > MINIMUM_BUN.minor
  }
  if (version.patch !== MINIMUM_BUN.patch) {
    return version.patch > MINIMUM_BUN.patch
  }
  return version.prerelease.length === 0
}

function verifyBunVersion(bunBin) {
  let output
  try {
    output = execFileSync(bunBin, ['--version'], {
      shell: false,
      encoding: 'utf8',
      timeout: BUN_VERSION_TIMEOUT_MS,
    }).trim()
  } catch (error) {
    throw new Error(
      `Unable to run Bun (${bunBin}). Install Bun 1.5.0 or newer from https://bun.sh and retry, or pass --bun <path>. (${describeError(error)})`,
    )
  }
  const version = parseBunVersion(output)
  if (version === undefined) {
    throw new Error(
      `Unable to parse Bun version from ${JSON.stringify(output)}. Bun 1.5.0 or newer is required.`,
    )
  }
  if (!meetsMinimumBunVersion(version)) {
    throw new Error(
      `Bun ${output} is below the required 1.5.0. AOT compilation requires Bun 1.5.0 or newer; install it from https://bun.sh.`,
    )
  }
  return output
}

function verifyRequiredInputs() {
  const missing = [ENTRYPOINT, ...EMBEDDED_ASSETS].filter(
    (entry) => !existsSync(resolve(root, entry)),
  )
  if (missing.length > 0) {
    throw new Error(`Missing required build input(s): ${missing.join(', ')}`)
  }
}

function runBunBuild(bunBin, outfile, trim) {
  const args = [
    'build',
    '--compile',
    '--aot',
    '--define',
    '__AATA_STANDALONE_BINARY__=true',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    ...(trim ? ['--trim'] : []),
    ...EMBEDDED_ASSETS.flatMap((asset) => ['--asset', asset]),
    '--outfile',
    outfile,
    ENTRYPOINT,
  ]
  try {
    execFileSync(bunBin, args, {
      cwd: root,
      shell: false,
      stdio: 'inherit',
      timeout: BUILD_TIMEOUT_MS,
    })
  } catch (error) {
    throw new Error(`Bun build failed: ${describeError(error)}`)
  }
}

function summarizeBinary(outfile) {
  const bytes = statSync(outfile).size
  const megabytes = (bytes / (1024 * 1024)).toFixed(1)
  const hash = createHash('sha256').update(readFileSync(outfile)).digest('hex')
  const relativePath = relative(root, outfile)
  const displayPath = relativePath.startsWith('..') ? outfile : relativePath
  return `Built ${displayPath} (${megabytes} MB, sha256 ${hash})`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(USAGE)
    return
  }
  const outfile =
    options.outfile === undefined
      ? defaultOutfile()
      : resolve(process.cwd(), options.outfile)
  const bunVersion = verifyBunVersion(options.bun)
  verifyRequiredInputs()
  mkdirSync(dirname(outfile), { recursive: true })
  runBunBuild(options.bun, outfile, options.trim)
  if (process.platform !== 'win32') {
    chmodSync(outfile, 0o755)
  }
  console.log(`${summarizeBinary(outfile)} (Bun ${bunVersion})`)
}

main().catch((error) => {
  console.error(`build-binary failed: ${describeError(error)}`)
  process.exitCode = 1
})
