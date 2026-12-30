#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const COMMAND_TIMEOUT_MS = 30_000
const START_TIMEOUT_MS = 10_000
const SHUTDOWN_TIMEOUT_MS = 5_000
const EXPECTED_SUBCOMMANDS = ['setup', 'start', 'doctor', 'skill']

const USAGE = `Usage: node scripts/verify-binary.mjs [options]

Options:
  --binary <path>    Path to compiled binary (default: artifacts/binaries/aata[.exe])
  --help             Print usage and exit 0
`

function parseArgs(argv) {
  const options = { help: false, binary: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--binary') {
      const value = argv[index + 1]
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        throw new Error('--binary requires a path')
      }
      options.binary = value
      index += 1
      continue
    }
    if (arg.startsWith('--binary=')) {
      const value = arg.slice('--binary='.length)
      if (value.length === 0) {
        throw new Error('--binary requires a path')
      }
      options.binary = value
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

function defaultBinary() {
  const binaryName = process.platform === 'win32' ? 'aata.exe' : 'aata'
  return resolve(root, 'artifacts', 'binaries', binaryName)
}

function describeError(error) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const stderr =
    error.stderr === undefined || error.stderr === null
      ? ''
      : String(error.stderr).trim()
  const stdout =
    error.stdout === undefined || error.stdout === null
      ? ''
      : String(error.stdout).trim()
  const details = [stderr, stdout].filter((part) => part.length > 0)
  return details.length > 0
    ? `${error.message}\n${details.join('\n')}`
    : error.message
}

function createChildEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'ANY_AGENT_ALEXA_CONFIG') {
      continue
    }
    if (value !== undefined) {
      env[key] = value
    }
  }
  return env
}

function runBinary(binaryPath, args, options) {
  try {
    return execFileSync(binaryPath, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(
      `Command failed: ${binaryPath} ${args.join(' ')}\n${describeError(error)}`,
    )
  }
}

function parseJsonOutput(output, label) {
  try {
    return JSON.parse(output)
  } catch (error) {
    throw new Error(
      `${label} did not print valid JSON: ${describeError(error)}\n${output}`,
    )
  }
}

function writeBridgeConfig(configPath, options) {
  const config = {
    version: 1,
    server: {
      host: '127.0.0.1',
      port: options.publicPort ?? 3456,
    },
    localApi: {
      enabled: true,
      host: '127.0.0.1',
      port: options.localPort ?? 3457,
    },
    alexa: {
      applicationId:
        options.applicationId ??
        'amzn1.ask.skill.00000000-0000-0000-0000-000000000000',
      allowedUserIds: options.allowedUserIds,
      defaultLocale: 'en-US',
      devBypassSignature: false,
    },
    storage: { dbPath: options.dbPath },
    defaults: {
      agentId: 'echo',
      securityMode: 'read-only',
    },
    agents: {
      echo: {
        driver: 'generic-cli',
        displayName: 'Echo',
        enabled: true,
        driverConfig: {
          command: process.execPath,
          argsTemplate: ['{{prompt}}'],
        },
      },
    },
    workspaces: {},
  }
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
}

function delay(ms) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms)
  })
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    }),
  ]).finally(() => {
    clearTimeout(timer)
  })
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => {
          reject(new Error('Failed to allocate a free loopback port'))
        })
        return
      }
      const { port } = address
      server.close(() => resolvePort(port))
    })
  })
}

async function verifyLiveDaemon(binaryPath, tempRoot, env, expectedVersion) {
  const publicPort = await getFreePort()
  let localPort = await getFreePort()
  while (localPort === publicPort) {
    localPort = await getFreePort()
  }
  const liveDir = join(tempRoot, 'live')
  const configPath = join(liveDir, 'config.json')
  const dbPath = join(liveDir, 'bridge.db')
  writeBridgeConfig(configPath, {
    publicPort,
    localPort,
    dbPath,
    allowedUserIds: ['amzn1.ask.account.TESTUSER'],
  })

  const child = spawn(binaryPath, ['start', '--config', configPath], {
    cwd: tempRoot,
    env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  let exited = false
  let spawnFailure
  const exitPromise = new Promise((resolveExit) => {
    child.once('error', (error) => {
      spawnFailure = error
      exited = true
      resolveExit({ code: null, signal: null })
    })
    child.once('exit', (code, signal) => {
      exited = true
      resolveExit({ code, signal })
    })
  })
  const logs = () =>
    `\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n---------------`

  try {
    let healthPayload
    const deadline = Date.now() + START_TIMEOUT_MS
    let lastError
    while (Date.now() < deadline) {
      if (spawnFailure !== undefined) {
        throw new Error(
          `Failed to spawn daemon binary: ${describeError(spawnFailure)}${logs()}`,
        )
      }
      if (exited) {
        const exitInfo = await exitPromise
        throw new Error(
          `Daemon exited before becoming healthy (code ${String(exitInfo.code)}, signal ${String(exitInfo.signal)})${logs()}`,
        )
      }
      try {
        const response = await fetch(
          `http://127.0.0.1:${String(publicPort)}/healthz`,
        )
        if (response.status === 200) {
          healthPayload = await response.json()
          break
        }
        lastError = new Error(
          `/healthz returned HTTP ${String(response.status)}`,
        )
      } catch (error) {
        lastError = error
      }
      await delay(100)
    }
    if (healthPayload === undefined) {
      throw new Error(
        `Timed out after ${String(START_TIMEOUT_MS)}ms waiting for http://127.0.0.1:${String(publicPort)}/healthz (${describeError(lastError)})${logs()}`,
      )
    }
    if (
      healthPayload === null ||
      typeof healthPayload !== 'object' ||
      healthPayload.ok !== true
    ) {
      throw new Error(
        `/healthz response was not healthy: ${JSON.stringify(healthPayload)}`,
      )
    }
    if (healthPayload.version !== expectedVersion) {
      throw new Error(
        `/healthz version ${JSON.stringify(healthPayload.version)} did not match ${JSON.stringify(expectedVersion)}`,
      )
    }

    const statusResponse = await fetch(
      `http://127.0.0.1:${String(localPort)}/api/status`,
    )
    if (statusResponse.status !== 200) {
      throw new Error(
        `/api/status returned HTTP ${String(statusResponse.status)}`,
      )
    }
    let statusPayload
    try {
      statusPayload = await statusResponse.json()
    } catch (error) {
      throw new Error(
        `/api/status did not return JSON: ${describeError(error)}`,
      )
    }
    if (
      statusPayload === null ||
      typeof statusPayload !== 'object' ||
      statusPayload.ok !== true
    ) {
      throw new Error(
        `/api/status returned an unexpected payload: ${JSON.stringify(statusPayload)}`,
      )
    }

    if (!existsSync(dbPath)) {
      throw new Error(`SQLite database was not created at ${dbPath}`)
    }

    if (process.platform === 'win32') {
      child.kill()
    } else {
      child.kill('SIGTERM')
    }
    const exitInfo = await withTimeout(
      exitPromise,
      SHUTDOWN_TIMEOUT_MS,
      `Daemon did not exit within ${String(SHUTDOWN_TIMEOUT_MS)}ms after shutdown signal${logs()}`,
    )
    if (process.platform !== 'win32' && exitInfo.code !== 0) {
      throw new Error(
        `Daemon exited with code ${String(exitInfo.code)} and signal ${String(exitInfo.signal)}${logs()}`,
      )
    }
  } finally {
    if (!exited) {
      child.kill('SIGKILL')
      await withTimeout(
        exitPromise,
        SHUTDOWN_TIMEOUT_MS,
        'Daemon did not exit after SIGKILL',
      ).catch(() => undefined)
    }
  }
}

async function verifyBinary(binaryPath) {
  if (!existsSync(binaryPath) || !statSync(binaryPath).isFile()) {
    throw new Error(
      `Binary not found or not a file at ${binaryPath}. Run "pnpm build:binary" first.`,
    )
  }
  const cliPackage = JSON.parse(
    readFileSync(join(root, 'packages', 'cli', 'package.json'), 'utf8'),
  )
  if (typeof cliPackage.version !== 'string' || cliPackage.version === '') {
    throw new Error('packages/cli/package.json is missing a valid version')
  }
  const expectedVersion = cliPackage.version
  const env = createChildEnv()
  const tempRoot = mkdtempSync(join(tmpdir(), 'aata-binary-verify-'))

  try {
    const versionOutput = runBinary(binaryPath, ['--version'], {
      cwd: tempRoot,
      env,
    }).trim()
    if (versionOutput !== expectedVersion) {
      throw new Error(
        `--version printed ${JSON.stringify(versionOutput)}, expected ${JSON.stringify(expectedVersion)}`,
      )
    }

    const helpOutput = runBinary(binaryPath, ['--help'], {
      cwd: tempRoot,
      env,
    })
    for (const subcommand of EXPECTED_SUBCOMMANDS) {
      if (!helpOutput.includes(subcommand)) {
        throw new Error(`--help output does not mention ${subcommand}`)
      }
    }

    if (process.platform !== 'win32') {
      const symlinkPath = join(tempRoot, 'aata-symlink')
      symlinkSync(binaryPath, symlinkPath)
      const symlinkVersion = runBinary(symlinkPath, ['--version'], {
        cwd: tempRoot,
        env,
      }).trim()
      if (symlinkVersion !== expectedVersion) {
        throw new Error(
          `symlink --version printed ${JSON.stringify(symlinkVersion)}, expected ${JSON.stringify(expectedVersion)}`,
        )
      }
    }

    const envFile = join(tempRoot, '.env')
    writeFileSync(
      envFile,
      'ANY_AGENT_ALEXA_CONFIG=/nonexistent/should-not-autoload.json\n',
    )
    let configPathOutput
    try {
      configPathOutput = runBinary(binaryPath, ['config', 'path'], {
        cwd: tempRoot,
        env,
      })
    } finally {
      rmSync(envFile, { force: true })
    }
    if (configPathOutput.includes('should-not-autoload.json')) {
      throw new Error('.env file was autoloaded by the compiled binary')
    }

    const cfgDir = join(tempRoot, 'cfg')
    const configPath = join(cfgDir, 'config.json')
    const initOutput = runBinary(
      binaryPath,
      [
        'setup',
        'init',
        '--config',
        configPath,
        '--agent',
        'claude-code',
        '--locale',
        'en-US',
        '--yes',
        '--json',
      ],
      { cwd: tempRoot, env },
    )
    const initPayload = parseJsonOutput(initOutput, 'setup init')
    if (initPayload.status !== 'ready') {
      throw new Error(
        `setup init returned status ${JSON.stringify(initPayload.status)}`,
      )
    }
    for (const assetPath of [
      join(cfgDir, 'skill-package', 'skill.json'),
      join(
        cfgDir,
        'skill-package',
        'interactionModels',
        'custom',
        'en-US.json',
      ),
    ]) {
      if (!existsSync(assetPath)) {
        throw new Error(`setup init did not create ${assetPath}`)
      }
      try {
        JSON.parse(readFileSync(assetPath, 'utf8'))
      } catch (error) {
        throw new Error(
          `setup init wrote invalid JSON at ${assetPath}: ${describeError(error)}`,
        )
      }
    }

    const endpointUrl = 'https://example.trycloudflare.com/alexa'
    const configureOutput = runBinary(
      binaryPath,
      [
        'skill',
        'configure',
        '--config',
        configPath,
        '--endpoint-url',
        endpointUrl,
        '--ssl-cert',
        'Wildcard',
        '--regenerate-package',
        '--yes',
        '--json',
      ],
      { cwd: tempRoot, env },
    )
    const configurePayload = parseJsonOutput(configureOutput, 'skill configure')
    if (configurePayload.status !== 'updated') {
      throw new Error(
        `skill configure returned status ${JSON.stringify(configurePayload.status)}`,
      )
    }
    const skillJson = readFileSync(
      join(cfgDir, 'skill-package', 'skill.json'),
      'utf8',
    )
    if (!skillJson.includes(endpointUrl)) {
      throw new Error(`regenerated skill.json does not contain ${endpointUrl}`)
    }

    const daemonDir = join(tempRoot, 'daemon')
    const daemonConfigPath = join(daemonDir, 'config.json')
    writeBridgeConfig(daemonConfigPath, {
      dbPath: join(daemonDir, 'bridge.db'),
      allowedUserIds: ['amzn1.ask.account.TESTUSER'],
    })
    const doctorOutput = runBinary(
      binaryPath,
      ['doctor', '--config', daemonConfigPath, '--json'],
      { cwd: tempRoot, env },
    )
    const doctorPayload = parseJsonOutput(doctorOutput, 'doctor')
    const checks = doctorPayload?.data?.checks
    if (!Array.isArray(checks)) {
      throw new Error(
        `doctor JSON is missing data.checks: ${JSON.stringify(doctorPayload)}`,
      )
    }
    const checkNamed = (name) => checks.find((check) => check?.name === name)
    const runtimeCheck = checkNamed('node-runtime')
    if (runtimeCheck?.status !== 'pass') {
      throw new Error(
        `doctor node-runtime check did not pass: ${JSON.stringify(runtimeCheck)}`,
      )
    }
    if (
      !/Bun \d+\.\d+.*standalone binary.*node:sqlite/.test(
        String(runtimeCheck.detail ?? ''),
      )
    ) {
      throw new Error(
        `doctor node-runtime detail did not report a Bun standalone binary with node:sqlite: ${JSON.stringify(runtimeCheck.detail)}`,
      )
    }
    const configCheck = checkNamed('config')
    if (configCheck?.status !== 'pass') {
      throw new Error(
        `doctor config check did not pass: ${JSON.stringify(configCheck)}`,
      )
    }
    const sqliteCheck = checkNamed('sqlite')
    if (sqliteCheck?.status !== 'pass') {
      throw new Error(
        `doctor sqlite check did not pass: ${JSON.stringify(sqliteCheck)}`,
      )
    }
    for (const check of checks) {
      const detail = String(check?.detail ?? '')
      if (
        detail.includes('ENOENT') ||
        detail.includes('Package manifest') ||
        detail.includes('Cannot find module')
      ) {
        throw new Error(
          `doctor check ${JSON.stringify(check?.name)} reported a load error: ${detail}`,
        )
      }
    }

    await verifyLiveDaemon(binaryPath, tempRoot, env, expectedVersion)
  } finally {
    rmSync(tempRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(USAGE)
    return
  }
  const binaryPath =
    options.binary === undefined
      ? defaultBinary()
      : resolve(process.cwd(), options.binary)
  await verifyBinary(binaryPath)
  console.log(`Binary verification passed for ${binaryPath}.`)
}

main().catch((error) => {
  console.error(`Binary verification failed: ${describeError(error)}`)
  process.exitCode = 1
})
