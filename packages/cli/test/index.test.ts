import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  CLI_VERSION,
  buildProgram,
  isDirectInvocation,
  main,
  runDoctor,
  runSetup,
} from '../src/index.js'
import {
  createClackPromptAdapter,
  type ClackPromptModule,
} from '../src/ui/clack.js'
import { captureIo, freePort, tempDir, writeCliConfig } from './helpers.js'

const HEAVY_MODULE_FRAGMENTS = [
  '/node_modules/fastify/',
  '/node_modules/ask-sdk-core/',
  '/node_modules/@clack/prompts/',
  '/setup/planner.js',
  '/config/editable-state.js',
  '/config/transaction.js',
] as const

function runWithModuleTrace(
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): {
  status: number | null
  stdout: string
  stderr: string
  loadedUrls: string[]
} {
  const dir = tempDir()
  const hookPath = join(dir, 'trace-hook.mjs')
  const preloadPath = join(dir, 'trace-preload.mjs')
  const tracePath = join(dir, 'trace.log')
  writeFileSync(tracePath, '')
  writeFileSync(
    hookPath,
    [
      "import { appendFileSync } from 'node:fs'",
      'export async function resolve(specifier, context, nextResolve) {',
      '  const result = await nextResolve(specifier, context)',
      '  appendFileSync(process.env.AATA_MODULE_TRACE, `${result.url}\\n`)',
      '  return result',
      '}',
      '',
    ].join('\n'),
  )
  writeFileSync(
    preloadPath,
    [
      "import { register } from 'node:module'",
      "register('./trace-hook.mjs', import.meta.url)",
      '',
    ].join('\n'),
  )
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(preloadPath).href, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, ...env, AATA_MODULE_TRACE: tracePath },
    },
  )
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    loadedUrls: readFileSync(tracePath, 'utf8')
      .split('\n')
      .filter((line) => line !== ''),
  }
}

function assertNoHeavyModulesLoaded(loadedUrls: readonly string[]): void {
  const heavy = loadedUrls.filter((url) =>
    HEAVY_MODULE_FRAGMENTS.some((fragment) => url.includes(fragment)),
  )
  expect(heavy).toEqual([])
}

function createPromptEventsOutput(events: string[]): NodeJS.WriteStream {
  return {
    write: (chunk: string) => {
      events.push(`stream:${chunk}`)
      return true
    },
  } as unknown as NodeJS.WriteStream
}

function fakeClackModule(events: string[]): ClackPromptModule {
  const record =
    (label: string) =>
    (message: string): void => {
      events.push(`${label}:${message}`)
    }
  return {
    updateSettings: () => undefined,
    intro: record('clack:intro'),
    outro: record('clack:outro'),
    note: (message: string, title?: string) => {
      events.push(`clack:note:${title ?? 'Note'}:${message}`)
    },
    log: {
      info: record('clack:log.info'),
      success: record('clack:log.success'),
      warn: record('clack:log.warn'),
      error: record('clack:log.error'),
      message: record('clack:log.message'),
    },
    text: async (promptOptions: { message: string }) => {
      events.push(`clack:text:${promptOptions.message}`)
      return 'value'
    },
    password: async () => null,
    confirm: async () => null,
    select: async () => null,
    multiselect: async () => null,
    isCancel: () => false,
  } as unknown as ClackPromptModule
}

function commandAt(
  root: ReturnType<typeof buildProgram>,
  path: readonly string[],
): ReturnType<typeof buildProgram> {
  let current = root
  for (const name of path) {
    const next = current.commands.find((command) => command.name() === name)
    if (next === undefined) {
      throw new Error(`Missing command: ${path.join(' ')}`)
    }
    current = next
  }
  return current
}

describe('direct invocation detection', () => {
  it('returns true for a standalone Bun binary even when realpath fails', () => {
    expect(
      isDirectInvocation({
        argv1: '/usr/local/bin/aata',
        moduleUrl: 'file:///$bunfs/root/packages/cli/src/index.ts',
        versions: { bun: '1.5.0' },
        resolveRealpath: () => {
          throw new Error('ENOENT')
        },
      }),
    ).toBe(true)
    expect(
      isDirectInvocation({
        moduleUrl: 'file:///$bunfs/root/packages/cli/src/index.ts',
        versions: { bun: '1.5.0' },
        isBunMain: true,
      }),
    ).toBe(true)
    expect(
      isDirectInvocation({
        argv1: 'C:\\aata\\aata.exe',
        moduleUrl: 'file:///C:/virtual/index.ts',
        versions: { bun: '1.5.0' },
        isBunMain: true,
        resolveRealpath: () => {
          throw new Error('ENOENT')
        },
      }),
    ).toBe(true)
  })

  it('returns false when imported under Bun with isBunMain false and non-matching argv1', () => {
    expect(
      isDirectInvocation({
        argv1: '/repo/node_modules/vitest/vitest.mjs',
        moduleUrl: 'file:///repo/packages/cli/src/index.ts',
        versions: { bun: '1.5.0' },
        isBunMain: false,
      }),
    ).toBe(false)
  })

  it('returns false when imported as a library under Node', () => {
    expect(
      isDirectInvocation({
        argv1: '/repo/node_modules/vitest/vitest.mjs',
        moduleUrl: 'file:///repo/packages/cli/src/index.ts',
      }),
    ).toBe(false)
    expect(isDirectInvocation()).toBe(false)
  })

  it('returns true for direct and symlink invocation under Node', () => {
    const dir = tempDir()
    const realScript = join(dir, 'real-index.js')
    writeFileSync(realScript, '')
    const moduleUrl = pathToFileURL(realpathSync(realScript)).href
    expect(isDirectInvocation({ argv1: realScript, moduleUrl })).toBe(true)

    const symlinkPath = join(dir, 'aata')
    let linked = false
    try {
      symlinkSync(realScript, symlinkPath)
      linked = true
    } catch {
      // Symlink creation may not be permitted on every platform.
    }
    expect(
      isDirectInvocation({
        argv1: linked ? symlinkPath : '/usr/local/bin/aata',
        moduleUrl,
        resolveRealpath: () => realpathSync(realScript),
      }),
    ).toBe(true)
    if (linked) {
      expect(isDirectInvocation({ argv1: symlinkPath, moduleUrl })).toBe(true)
    }
  })
})

describe('AATA CLI program', () => {
  it('exposes the new command tree and no legacy commands', () => {
    const program = buildProgram()
    expect(program.name()).toBe('aata')
    expect(program.commands.map((command) => command.name())).toEqual([
      'setup',
      'start',
      'doctor',
      'agents',
      'workspaces',
      'locales',
      'security',
      'invocation',
      'config',
      'echo',
      'skill',
    ])
    expect(program.commands.some((command) => command.name() === 'init')).toBe(
      false,
    )
    expect(
      program.commands.some((command) => command.name() === 'set-pin'),
    ).toBe(false)
    expect(program.options.map((option) => option.long)).toEqual(
      expect.arrayContaining([
        '--config',
        '--dry-run',
        '--json',
        '--yes',
        '--accessible',
      ]),
    )

    const agents = program.commands.find(
      (command) => command.name() === 'agents',
    )
    expect(agents?.commands.map((command) => command.name())).toEqual([
      'list',
      'add',
      'configure',
      'remove',
      'default',
    ])
    for (const name of ['add', 'configure']) {
      const command = agents?.commands.find((entry) => entry.name() === name)
      expect(command?.options.map((option) => option.long)).toEqual(
        expect.arrayContaining([
          '--agy-binary',
          '--effort',
          '--sandbox',
          '--no-sandbox',
        ]),
      )
    }
    const setup = program.commands.find((command) => command.name() === 'setup')
    expect(setup?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining([
        '--resume',
        '--application-id',
        '--user-id',
        '--agent',
        '--locale',
        '--default-locale',
        '--default-agent',
        '--workspace',
        '--mode',
        '--pin',
        '--endpoint-url',
        '--ssl-cert',
        '--deploy-skill',
        '--invocation',
      ]),
    )
    expect(setup?.commands.map((command) => command.name())).toEqual([
      'status',
      'init',
      'pair',
    ])
    const security = program.commands.find(
      (command) => command.name() === 'security',
    )
    expect(security?.commands.map((command) => command.name())).toEqual([
      'show',
      'mode',
      'pin',
      'users',
    ])
    expect(
      security?.commands
        .find((command) => command.name() === 'users')
        ?.commands.map((command) => command.name()),
    ).toEqual(['list', 'add', 'remove'])
    const echo = program.commands.find((command) => command.name() === 'echo')
    expect(echo?.commands.map((command) => command.name())).toEqual([
      'devices',
      'speak',
      'command',
      'ask',
      'bind',
      'setup',
    ])
    const echoSetup = echo?.commands.find(
      (command) => command.name() === 'setup',
    )
    expect(echoSetup?.options.map((option) => option.long)).toContain(
      '--binary',
    )
    const echoDevices = echo?.commands.find(
      (command) => command.name() === 'devices',
    )
    expect(echoDevices?.options.map((option) => option.long)).toContain(
      '--binary',
    )
    const skill = program.commands.find((command) => command.name() === 'skill')
    expect(skill?.commands.map((command) => command.name())).toEqual([
      'auth',
      'deploy',
      'configure',
      'status',
      'list',
    ])
    const deploy = skill?.commands.find(
      (command) => command.name() === 'deploy',
    )
    expect(deploy?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining([
        '--endpoint-url',
        '--ssl-cert',
        '--vendor-id',
        '--skill-id',
        '--profile',
        '--binary',
      ]),
    )
    const list = skill?.commands.find((command) => command.name() === 'list')
    expect(list?.options.map((option) => option.long)).toEqual([
      '--vendor-id',
      '--profile',
      '--binary',
    ])
  })

  it('publishes aata and aata-agents bins only', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      name: string
      bin: Record<string, string>
      publishConfig?: { access?: string }
    }
    expect(packageJson.name).toBe('aata-agents')
    expect(packageJson.bin).toEqual({
      aata: './dist/index.js',
      'aata-agents': './dist/index.js',
    })
    expect(packageJson.publishConfig?.access).toBe('public')
  })

  it('dispatches doctor through main and reports the exit code', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode

    try {
      const code = await main([
        'node',
        'aata',
        'doctor',
        '--config',
        configPath,
        '--json',
      ])
      expect(code).toBe(0)
      const report = JSON.parse(chunks.join('')) as {
        status: string
        data: { ok: boolean; checks: unknown[] }
      }
      expect(report.status).toBe('ready')
      expect(report.data.ok).toBe(true)
      expect(Array.isArray(report.data.checks)).toBe(true)
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('shows global options once in every subcommand help', () => {
    const program = buildProgram()
    const commandPaths: readonly (readonly string[])[] = [
      ['setup', 'status'],
      ['setup', 'init'],
      ['setup', 'pair'],
      ['skill', 'deploy'],
      ['skill', 'list'],
      ['agents', 'add'],
      ['locales', 'enable'],
      ['echo', 'devices'],
      ['doctor'],
    ]
    for (const path of commandPaths) {
      const help = commandAt(program, path).helpInformation()
      const label = path.join(' ')
      expect(help, label).toContain('Global Options:')
      expect(help.match(/--json\b/g)?.length ?? 0, label).toBe(1)
    }
  })

  it('shows only root global options in setup pair and status help', () => {
    const program = buildProgram()
    const pairHelp = commandAt(program, ['setup', 'pair']).helpInformation()
    for (const flag of [
      '--application-id',
      '--port',
      '--timeout',
      '--config',
      '--json',
      '--dry-run',
      '--yes',
      '--accessible',
    ]) {
      expect(pairHelp).toContain(flag)
    }
    for (const flag of [
      '--agent',
      '--locale',
      '--workspace',
      '--pin',
      '--deploy-skill',
      '--invocation',
      '--create-directory',
      '--resume',
      '--user-id',
      '--mode',
      '--endpoint-url',
      '--ssl-cert',
      '--default-locale',
      '--default-agent',
      '--default-workspace',
    ]) {
      expect(pairHelp, flag).not.toContain(flag)
    }
    expect(pairHelp).toContain('Options:')
    expect(pairHelp).toContain('Global Options:')
    const globalSection = pairHelp.split('Global Options:')[1] ?? ''
    expect(globalSection).toContain('--config')
    expect(globalSection).toContain('--dry-run')
    expect(globalSection).toContain('--json')
    expect(globalSection).toContain('--yes')
    expect(globalSection).toContain('--accessible')

    const statusHelp = commandAt(program, ['setup', 'status']).helpInformation()
    expect(statusHelp).toContain('Global Options:')
    expect(statusHelp).toContain('--config')
    expect(statusHelp).not.toContain('--agent')

    const setupHelp = commandAt(program, ['setup']).helpInformation()
    expect(setupHelp).toContain('--agent')
    const initHelp = commandAt(program, ['setup', 'init']).helpInformation()
    expect(initHelp).toContain('--agent')
    for (const flag of [
      '--resume',
      '--application-id',
      '--user-id',
      '--deploy-skill',
    ]) {
      expect(initHelp, flag).not.toContain(flag)
    }
  })

  it('emits a structured JSON error for Commander parse errors with --json', async () => {
    const chunks: string[] = []
    const errors: string[] = []
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        errors.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        '--config',
        '/tmp/aata-error/config.json',
        'agents',
        'list',
        '--unknown-flag',
        '--json',
      ])
      expect(code).toBe(1)
      const payload = JSON.parse(chunks.join('')) as {
        status: string
        actions: unknown[]
        changed: boolean
        configPath: string
        error: { code: string; message: string }
      }
      expect(payload).toMatchObject({
        status: 'error',
        actions: [],
        changed: false,
        configPath: '/tmp/aata-error/config.json',
        error: { code: 'INVALID_ARGUMENT' },
      })
      expect(payload.error.message).toContain("unknown option '--unknown-flag'")
      expect(payload.error.message.startsWith('error:')).toBe(false)
      expect(errors.join('')).toBe('')
    } finally {
      process.exitCode = previousExitCode
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
    }
  })

  it('emits clean JSON errors for groups without a subcommand', async () => {
    for (const args of [['--json'], ['agents', '--json']]) {
      const chunks: string[] = []
      const errors: string[] = []
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: unknown) => {
          chunks.push(String(chunk))
          return true
        })
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: unknown) => {
          errors.push(String(chunk))
          return true
        })
      const previousExitCode = process.exitCode
      try {
        const code = await main(['node', 'aata', ...args])
        expect(code, args.join(' ')).toBe(1)
        const payload = JSON.parse(chunks.join('')) as {
          status: string
          error: { code: string; message: string }
        }
        expect(payload.status, args.join(' ')).toBe('error')
        expect(payload.error.code, args.join(' ')).toBe('INVALID_ARGUMENT')
        expect(payload.error.message, args.join(' ')).not.toContain(
          'outputHelp',
        )
        expect(payload.error.message, args.join(' ')).toMatch(
          /command|subcommand/i,
        )
        expect(errors.join(''), args.join(' ')).toBe('')
      } finally {
        process.exitCode = previousExitCode
        stdoutSpy.mockRestore()
        stderrSpy.mockRestore()
      }
    }
  })

  it('resolves attached config flags and ignores option-value collisions', async () => {
    const runJsonError = async (
      args: readonly string[],
    ): Promise<{
      code: number
      payload: Record<string, unknown>
      stderr: string
    }> => {
      const chunks: string[] = []
      const errors: string[] = []
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: unknown) => {
          chunks.push(String(chunk))
          return true
        })
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: unknown) => {
          errors.push(String(chunk))
          return true
        })
      const previousExitCode = process.exitCode
      try {
        const code = await main(['node', 'aata', ...args])
        return {
          code,
          payload:
            chunks.length > 0
              ? (JSON.parse(chunks.join('')) as Record<string, unknown>)
              : {},
          stderr: errors.join(''),
        }
      } finally {
        process.exitCode = previousExitCode
        stdoutSpy.mockRestore()
        stderrSpy.mockRestore()
      }
    }

    const attachedShort = await runJsonError([
      '-c/tmp/custom.json',
      'agents',
      'list',
      '--unknown-flag',
      '--json',
    ])
    expect(attachedShort.code).toBe(1)
    expect(attachedShort.payload['configPath']).toBe('/tmp/custom.json')

    const attachedLong = await runJsonError([
      '--config=/tmp/eq.json',
      'agents',
      'list',
      '--unknown-flag',
      '--json',
    ])
    expect(attachedLong.code).toBe(1)
    expect(attachedLong.payload['configPath']).toBe('/tmp/eq.json')

    const spacedLong = await runJsonError([
      '--config',
      '/tmp/space.json',
      'agents',
      'list',
      '--unknown-flag',
      '--json',
    ])
    expect(spacedLong.code).toBe(1)
    expect(spacedLong.payload['configPath']).toBe('/tmp/space.json')

    const consumedJson = await runJsonError([
      '--config',
      '--json',
      'agents',
      'list',
      '--unknown-flag',
    ])
    expect(consumedJson.code).toBe(1)
    expect(consumedJson.payload).toEqual({})
    expect(consumedJson.stderr).toContain("unknown option '--unknown-flag'")

    const laterJson = await runJsonError([
      '--config',
      '--json',
      'agents',
      'list',
      '--unknown-flag',
      '--json',
    ])
    expect(laterJson.code).toBe(1)
    expect(laterJson.payload['status']).toBe('error')
    expect(String(laterJson.payload['configPath'])).not.toContain('--json')
  })

  it('keeps exit code 0 for --help and --version with --json', async () => {
    const chunks: string[] = []
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      expect(await main(['node', 'aata', '--version', '--json'])).toBe(0)
      expect(chunks.join('')).toContain(CLI_VERSION)
      chunks.length = 0
      expect(
        await main(['node', 'aata', 'agents', 'list', '--help', '--json']),
      ).toBe(0)
      expect(chunks.join('')).toContain('Usage: aata agents list')
    } finally {
      process.exitCode = previousExitCode
      stdoutSpy.mockRestore()
    }
  })

  it('fails fast on invalid start port flags before loading config', async () => {
    const cases: Array<{ args: string[]; expected: string }> = [
      {
        args: ['start', '--port', '52688abc'],
        expected:
          'Invalid --port value "52688abc". Expected an integer between 1 and 65535.',
      },
      {
        args: ['start', '--port', '-5'],
        expected:
          'Invalid --port value "-5". Expected an integer between 1 and 65535.',
      },
      {
        args: ['start', '--port', '70000'],
        expected:
          'Invalid --port value "70000". Expected an integer between 1 and 65535.',
      },
      {
        args: ['start', '--local-port', 'abc'],
        expected:
          'Invalid --local-port value "abc". Expected an integer between 1 and 65535.',
      },
    ]
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true)
    const previousExitCode = process.exitCode
    try {
      for (const entry of cases) {
        const errors: string[] = []
        const stderrSpy = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation((chunk: unknown) => {
            errors.push(String(chunk))
            return true
          })
        try {
          const code = await main([
            'node',
            'aata',
            ...entry.args,
            '--config',
            '/tmp/aata-missing-start-config.json',
          ])
          expect(code, entry.expected).toBe(1)
          expect(errors.join(''), entry.expected).toContain(entry.expected)
          expect(errors.join(''), entry.expected).not.toContain(
            'Cannot load config',
          )
        } finally {
          stderrSpy.mockRestore()
        }
      }
    } finally {
      process.exitCode = previousExitCode
      stdoutSpy.mockRestore()
    }
  })

  it('parses --json before and after subcommands', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const fixture = fileURLToPath(
      new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
    )
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const beforeCode = await main([
        'node',
        'aata',
        '--json',
        'echo',
        'devices',
        '--config',
        configPath,
        '--binary',
        fixture,
      ])
      expect(beforeCode).toBe(0)
      const before = JSON.parse(chunks.join('')) as {
        status: string
        data: { devices: Array<{ name: string }> }
      }
      expect(before.status).toBe('ready')
      expect(before.data.devices.map((device) => device.name)).toEqual([
        'Office',
        'Kitchen',
      ])

      chunks.length = 0
      const afterCode = await main([
        'node',
        'aata',
        'echo',
        'devices',
        '--config',
        configPath,
        '--binary',
        fixture,
        '--json',
      ])
      expect(afterCode).toBe(0)
      const after = JSON.parse(chunks.join('')) as {
        status: string
        data: { devices: Array<{ name: string }> }
      }
      expect(after.status).toBe('ready')
      expect(after.data.devices.map((device) => device.name)).toEqual([
        'Office',
        'Kitchen',
      ])
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('emits standard doctor JSON envelopes for pass and fail', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const passCapture = captureIo()
    expect(
      await runDoctor({
        config: configPath,
        json: true,
        io: passCapture.io,
      }),
    ).toBe(0)
    const passPayload = JSON.parse(passCapture.out.join('\n')) as {
      status: string
      configPath: string
      data: { ok: boolean; checks: unknown[] }
    }
    expect(passPayload).toMatchObject({
      status: 'ready',
      configPath,
      data: { ok: true },
    })
    expect(Array.isArray(passPayload.data.checks)).toBe(true)

    const failCapture = captureIo()
    const missingPath = join(dir, 'missing.json')
    expect(
      await runDoctor({
        config: missingPath,
        json: true,
        io: failCapture.io,
      }),
    ).toBe(1)
    const failPayload = JSON.parse(failCapture.out.join('\n')) as {
      status: string
      configPath: string
      error: { code: string; message: string }
      data: { ok: boolean; checks: unknown[] }
    }
    expect(failPayload).toMatchObject({
      status: 'error',
      configPath: missingPath,
      error: { code: 'DOCTOR_FAILED' },
      data: { ok: false },
    })
    expect(failPayload.error.message).toMatch(
      /^Doctor found \d+ failing check\(s\): .*config.*\.$/,
    )
    expect(Array.isArray(failPayload.data.checks)).toBe(true)

    const humanCapture = captureIo()
    expect(await runDoctor({ configPath, io: humanCapture.io })).toBe(0)
    const human = humanCapture.out.join('\n')
    expect(human).toContain('[PASS] config:')
    expect(human).toContain('Doctor: OK')
  })

  it('dispatches echo devices through main', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      outboundAlexa: {
        enabled: true,
        provider: 'alexacli',
        binary: fileURLToPath(
          new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
        ),
        timeoutMs: 2000,
        mode: 'speak',
        defaultDevice: 'Office',
      },
    })
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        'echo',
        'devices',
        '--config',
        configPath,
        '--json',
      ])
      expect(code).toBe(0)
      const result = JSON.parse(chunks.join('')) as {
        data: { devices: Array<{ name: string }> }
      }
      expect(result.data.devices.map((device) => device.name)).toEqual([
        'Office',
        'Kitchen',
      ])
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('dispatches echo setup through main and reports interactive requirement', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        'echo',
        'setup',
        '--config',
        configPath,
        '--json',
      ])
      expect(code).toBe(1)
      const result = JSON.parse(chunks.join('')) as {
        status: string
        error: { code: string; message: string }
      }
      expect(result.status).toBe('error')
      expect(result.error.code).toBe('ECHO_SETUP_FLAGS_REQUIRED')
      expect(result.error.message).toContain('--device')
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('parses --no-sandbox and --effort for agents configure', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as {
      agents: Record<string, unknown>
    }
    raw.agents['antigravity'] = {
      driver: 'antigravity',
      displayName: 'Antigravity',
      aliases: ['antigravity', 'agy'],
      enabled: true,
      driverConfig: { agyBinary: 'agy', sandbox: true, effort: 'low' },
    }
    writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`)
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true)
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        'agents',
        'configure',
        'antigravity',
        '--config',
        configPath,
        '--no-sandbox',
        '--effort',
        'xhigh',
        '--yes',
        '--json',
      ])
      expect(code).toBe(0)
      const configured = JSON.parse(readFileSync(configPath, 'utf8')) as {
        agents: {
          antigravity: { driverConfig: Record<string, unknown> }
        }
      }
      expect(configured.agents.antigravity.driverConfig).toMatchObject({
        sandbox: false,
        effort: 'xhigh',
      })
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })

  it('does not emit SQLite warnings when printing --help', () => {
    const cliPath = fileURLToPath(new URL('../dist/index.js', import.meta.url))
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: aata')
    expect(result.stderr).not.toContain('ExperimentalWarning')
    expect(result.stderr).not.toContain('SQLite')
  })

  it('keeps the CLI entrypoint imports lightweight', () => {
    const source = readFileSync(
      new URL('../src/index.ts', import.meta.url),
      'utf8',
    )
    const staticImports = [
      ...source.matchAll(
        /^(?:import|export)\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s+from\s+'([^']+)'|^import\s+'([^']+)'/gm,
      ),
    ].map((match) => ({
      typeOnly: match[1] !== undefined,
      specifier: match[2] ?? match[3],
    }))
    expect(
      staticImports
        .filter((entry) => !entry.typeOnly)
        .map((entry) => entry.specifier),
    ).toEqual([
      'node:fs',
      'node:url',
      'commander',
      './node-warnings.js',
      './runtime.js',
    ])
  })

  it('does not load heavy modules for CLI startup or config path', () => {
    const cliPath = fileURLToPath(new URL('../dist/index.js', import.meta.url))

    const version = runWithModuleTrace([cliPath, '--version'])
    expect(version.status).toBe(0)
    expect(version.stdout.trim()).toBe(CLI_VERSION)
    expect(version.stderr).not.toContain('SQLite')
    assertNoHeavyModulesLoaded(version.loadedUrls)

    const help = runWithModuleTrace([cliPath, '--help'])
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('Usage: aata')
    expect(help.stderr).not.toContain('SQLite')
    assertNoHeavyModulesLoaded(help.loadedUrls)

    const configPath = runWithModuleTrace([cliPath, 'config', 'path'], {
      ANY_AGENT_ALEXA_CONFIG: '',
    })
    expect(configPath.status).toBe(0)
    expect(configPath.stdout.trim()).toBe(
      join(homedir(), '.any-agent-alexa', 'config.json'),
    )
    expect(configPath.stderr).not.toContain('SQLite')
    assertNoHeavyModulesLoaded(configPath.loadedUrls)

    const dir = tempDir()
    const runnerPath = join(dir, 'build-program.mjs')
    writeFileSync(
      runnerPath,
      [
        `const cli = await import(${JSON.stringify(pathToFileURL(cliPath).href)})`,
        'const program = cli.buildProgram()',
        "if (program.name() !== 'aata') process.exitCode = 2",
        `if (cli.CLI_VERSION !== ${JSON.stringify(CLI_VERSION)}) process.exitCode = 3`,
        '',
      ].join('\n'),
    )
    const buildProgramRun = runWithModuleTrace([runnerPath])
    expect(buildProgramRun.status).toBe(0)
    expect(buildProgramRun.stderr).not.toContain('SQLite')
    assertNoHeavyModulesLoaded(buildProgramRun.loadedUrls)
  })

  it('loads the prompt adapter lazily and preserves sync output ordering', async () => {
    const events: string[] = []
    const output = createPromptEventsOutput(events)
    const clack = fakeClackModule(events)
    let loads = 0
    const adapter = createClackPromptAdapter({
      output,
      loadClack: () => {
        loads += 1
        return clack
      },
    })
    expect(loads).toBe(0)

    adapter.intro('start')
    output.write('after-intro\n')
    adapter.outro('end')
    adapter.note('body', 'Title')
    adapter.log.info('info')
    adapter.log.success('success')
    adapter.log.warn('warn')
    adapter.log.error('error')
    adapter.log.message('message')

    expect(await adapter.text({ message: 'Prompt' })).toBe('value')
    expect(loads).toBe(1)
    expect(events).toEqual([
      'clack:intro:start',
      'stream:after-intro\n',
      'clack:outro:end',
      'clack:note:Title:body',
      'clack:log.info:info',
      'clack:log.success:success',
      'clack:log.warn:warn',
      'clack:log.error:error',
      'clack:log.message:message',
      'clack:text:Prompt',
    ])
  })

  it('loads the default clack module on first synchronous use', () => {
    const events: string[] = []
    const adapter = createClackPromptAdapter({
      output: createPromptEventsOutput(events),
    })
    adapter.log.info('real clack message')
    expect(events.join('')).toContain('real clack message')
  })

  it('falls back safely on engine load failure and retries after recovery', async () => {
    const events: string[] = []
    const output = createPromptEventsOutput(events)
    const clack = fakeClackModule(events)
    let attempts = 0
    let failure: Error | null = new Error('clack unavailable')
    const adapter = createClackPromptAdapter({
      output,
      loadClack: () => {
        attempts += 1
        if (failure !== null) {
          throw failure
        }
        return clack
      },
    })

    expect(() => adapter.log.warn('fallback warning')).not.toThrow()
    expect(events).toEqual(['stream:fallback warning\n'])
    expect(attempts).toBe(1)

    await expect(adapter.text({ message: 'Prompt' })).rejects.toThrow(
      'clack unavailable',
    )
    expect(attempts).toBe(2)

    failure = null
    adapter.log.warn('recovered')
    expect(events).toEqual([
      'stream:fallback warning\n',
      'clack:log.warn:recovered',
    ])
    expect(attempts).toBe(3)

    await expect(adapter.text({ message: 'Prompt' })).resolves.toBe('value')
    expect(attempts).toBe(3)
    expect(events).toEqual([
      'stream:fallback warning\n',
      'clack:log.warn:recovered',
      'clack:text:Prompt',
    ])
  })

  it('does not emit SQLite warnings during doctor', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const cliPath = fileURLToPath(new URL('../dist/index.js', import.meta.url))
    const result = spawnSync(
      process.execPath,
      [cliPath, 'doctor', '--config', configPath, '--json'],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
    const payload = JSON.parse(result.stdout) as {
      status: string
      data: { ok: boolean; checks: unknown[] }
    }
    expect(payload.status).toBe('ready')
    expect(payload.data.ok).toBe(true)
    expect(Array.isArray(payload.data.checks)).toBe(true)
    expect(result.stderr).not.toContain('ExperimentalWarning')
    expect(result.stderr).not.toContain('SQLite')
  })

  it('does not emit SQLite warnings during setup --resume', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const setupCode = await runSetup({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      yes: true,
      json: true,
      io: { out: () => undefined, err: () => undefined },
      interactive: false,
    })
    expect(setupCode).toBe(1)
    const cliPath = fileURLToPath(new URL('../dist/index.js', import.meta.url))
    const result = spawnSync(
      process.execPath,
      [
        cliPath,
        'setup',
        '--resume',
        '--config',
        configPath,
        '--application-id',
        'amzn1.ask.skill.test',
        '--user-id',
        'amzn1.ask.account.test',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'ready' })
    expect(result.stdout).not.toContain('ExperimentalWarning')
    expect(result.stderr).not.toContain('ExperimentalWarning')
    expect(result.stderr).not.toContain('SQLite')
  })

  it.skipIf(process.platform === 'win32')(
    'does not emit SQLite warnings when starting the bridge',
    async () => {
      const dir = tempDir()
      const serverPort = await freePort()
      let localPort = await freePort()
      while (localPort === serverPort) {
        localPort = await freePort()
      }
      const configPath = writeCliConfig(dir, { serverPort, localPort })
      const cliPath = fileURLToPath(
        new URL('../dist/index.js', import.meta.url),
      )
      const child = spawn(
        process.execPath,
        [cliPath, 'start', '--config', configPath],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            clearTimeout(timeout)
            reject(
              new Error(
                `Timed out waiting for bridge start. stdout=${stdout} stderr=${stderr}`,
              ),
            )
          }, 10000)
          const onData = (): void => {
            if (stdout.includes('Alexa webhook listening')) {
              clearTimeout(timeout)
              resolve()
            }
          }
          child.stdout.on('data', onData)
          child.once('exit', (code, signal) => {
            clearTimeout(timeout)
            reject(
              new Error(
                `Bridge exited before listening (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
              ),
            )
          })
        })
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM')
          await new Promise<void>((resolve) => {
            child.once('exit', () => resolve())
          })
        }
      }
      expect(stdout).toContain('Alexa webhook listening')
      expect(stderr).not.toContain('ExperimentalWarning')
      expect(stderr).not.toContain('SQLite')
    },
  )

  it('dispatches skill list through main', async () => {
    const dir = tempDir()
    const fixture = fileURLToPath(
      new URL('../../../tests/fixtures/fake-ask.mjs', import.meta.url),
    )
    const statePath = join(dir, 'fake-ask-state.json')
    writeFileSync(
      statePath,
      `${JSON.stringify({
        skills: [
          {
            skillId: 'amzn1.ask.skill.main',
            nameByLocale: { 'en-US': 'Main Skill' },
            stage: 'development',
            lastUpdated: '2026-12-24T12:00:00Z',
            apis: ['custom'],
          },
        ],
      })}\n`,
    )
    const previousState = process.env.AATA_FAKE_ASK_STATE
    process.env.AATA_FAKE_ASK_STATE = statePath
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        'skill',
        'list',
        '--binary',
        fixture,
        '--json',
      ])
      expect(code).toBe(0)
      const result = JSON.parse(chunks.join('')) as {
        status: string
        data: { vendorId: string; skills: Array<{ skillId: string }> }
      }
      expect(result.status).toBe('ready')
      expect(result.data.vendorId).toBe('VENDOR_1')
      expect(result.data.skills.map((skill) => skill.skillId)).toEqual([
        'amzn1.ask.skill.main',
      ])
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
      if (previousState === undefined) {
        delete process.env.AATA_FAKE_ASK_STATE
      } else {
        process.env.AATA_FAKE_ASK_STATE = previousState
      }
    }
  })

  it('returns 1 through main for an invalid config', async () => {
    const dir = tempDir()
    const chunks: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        chunks.push(String(chunk))
        return true
      })
    const previousExitCode = process.exitCode
    try {
      const code = await main([
        'node',
        'aata',
        'doctor',
        '--config',
        join(dir, 'missing.json'),
        '--json',
      ])
      expect(code).toBe(1)
      const payload = JSON.parse(chunks.join('')) as {
        status: string
        error: { code: string }
        data: { ok: boolean }
      }
      expect(payload.status).toBe('error')
      expect(payload.error.code).toBe('DOCTOR_FAILED')
      expect(payload.data.ok).toBe(false)
    } finally {
      process.exitCode = previousExitCode
      writeSpy.mockRestore()
    }
  })
})
