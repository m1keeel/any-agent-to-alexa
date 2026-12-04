import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildProgram, main } from '../src/index.js'
import { tempDir, writeCliConfig } from './helpers.js'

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
        '--invocation',
      ]),
    )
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
    const logs: string[] = []
    const logSpy = vi
      .spyOn(console, 'log')
      .mockImplementation((line: unknown) => {
        logs.push(String(line))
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
      const report = JSON.parse(logs.join('\n')) as { ok: boolean }
      expect(report.ok).toBe(true)
    } finally {
      process.exitCode = previousExitCode
      logSpy.mockRestore()
    }
  })

  it('returns 1 through main for an invalid config', async () => {
    const dir = tempDir()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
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
    } finally {
      process.exitCode = previousExitCode
      logSpy.mockRestore()
    }
  })
})
