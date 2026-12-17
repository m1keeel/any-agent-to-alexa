import { describe, expect, it } from 'vitest'
import { DriverError } from '@any-agent-alexa/core'
import { DriverRegistry } from '../src/index.js'

describe('DriverRegistry', () => {
  it('registers all Phase 2 driver kinds', () => {
    const registry = new DriverRegistry()
    expect(registry.registeredKinds().sort()).toEqual([
      'acp',
      'antigravity',
      'claude-code',
      'codex',
      'generic-cli',
      'hermes',
      'http-agent',
      'opencode',
    ])
    for (const kind of registry.registeredKinds()) {
      expect(registry.getDriver(kind)?.kind).toBe(kind)
    }
    expect(registry.getDriver('bogus')).toBeUndefined()
  })

  it('validates and normalizes driver config with Zod defaults', () => {
    const registry = new DriverRegistry()
    const claude = registry.validateDriverConfig('claude-code', {})
    expect(claude['command']).toBe('claude')
    expect(claude['extraArgs']).toEqual([])
    expect(claude['autoPermissionMode']).toBe('bypassPermissions')

    const generic = registry.validateDriverConfig('generic-cli', {
      command: 'echo',
      argsTemplate: ['{{prompt}}'],
    })
    expect(generic['outputMode']).toBe('text')

    const opencode = registry.validateDriverConfig('opencode', {})
    expect(opencode['opencodeBinary']).toBe('opencode')
    expect(opencode['version']).toBe('auto')
    expect(opencode['transport']).toBe('auto')
    expect(opencode['acpInitTimeoutMs']).toBe(10000)

    const codex = registry.validateDriverConfig('codex', {})
    expect(codex['command']).toBe('codex')
    expect(codex['writeSandbox']).toBe('workspace-write')
    expect(codex['skipGitRepoCheck']).toBe(true)

    const hermes = registry.validateDriverConfig('hermes', {})
    expect(hermes['hermesBinary']).toBe('hermes')
    expect(hermes['transport']).toBe('acp')
    expect(hermes['acpInitTimeoutMs']).toBe(15000)

    const antigravity = registry.validateDriverConfig('antigravity', {})
    expect(antigravity['agyBinary']).toBe('agy')
    expect(antigravity['sandbox']).toBe(false)
    expect(antigravity['addDirs']).toEqual([])
    expect(antigravity['acpInitTimeoutMs']).toBe(15000)
    expect(antigravity['requireMidRunPin']).toBe(false)
    expect(antigravity['mcpServers']).toEqual([])

    const httpAgent = registry.validateDriverConfig('http-agent', {
      baseUrl: 'http://127.0.0.1:8080',
    })
    expect(httpAgent['mode']).toBe('webhook')
    expect(httpAgent['requestPath']).toBe('/v1/ask')
  })

  it('rejects invalid configs with DRIVER_CONFIG_INVALID', () => {
    const registry = new DriverRegistry()
    try {
      registry.validateDriverConfig('generic-cli', {
        command: 'echo',
        argsTemplate: ['arg'],
      })
      expect.unreachable('expected missing {{prompt}} to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(DriverError)
      expect((error as DriverError).code).toBe('DRIVER_CONFIG_INVALID')
      expect((error as DriverError).message).toContain('{{prompt}}')
    }
  })

  it('rejects the removed pauseOnWriteInConfirmMode key instead of disabling the mid-run PIN', () => {
    const registry = new DriverRegistry()
    for (const kind of ['acp', 'opencode', 'antigravity']) {
      try {
        registry.validateDriverConfig(kind, {
          ...(kind === 'acp' ? { command: 'acp-agent' } : {}),
          pauseOnWriteInConfirmMode: true,
        })
        expect.unreachable(`expected ${kind} legacy config to fail`)
      } catch (error) {
        expect(error).toBeInstanceOf(DriverError)
        expect((error as DriverError).code).toBe('DRIVER_CONFIG_INVALID')
        expect((error as DriverError).message).toContain(
          'pauseOnWriteInConfirmMode',
        )
        expect((error as DriverError).message).toContain(
          'rename it to requireMidRunPin',
        )
      }
    }
  })

  it('rejects unknown driver kinds', () => {
    const registry = new DriverRegistry()
    expect(() => registry.validateDriverConfig('bogus', {})).toThrowError(
      expect.objectContaining({ code: 'DRIVER_NOT_FOUND' }),
    )
  })

  it('returns a configured generic-cli instance so capabilities reflect resume support', () => {
    const registry = new DriverRegistry()
    const base = registry.getDriver('generic-cli')
    expect(base?.capabilities.resumeSession).toBe(false)

    const resumed = registry.getDriver('generic-cli', {
      command: 'echo',
      argsTemplate: ['{{prompt}}'],
      resumeArgsTemplate: ['--resume', '{{sessionId}}', '{{prompt}}'],
    })
    expect(resumed).toBeDefined()
    expect(resumed).not.toBe(base)
    expect(resumed?.capabilities.resumeSession).toBe(true)
  })
})
