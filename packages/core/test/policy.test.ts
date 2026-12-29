import { describe, expect, it } from 'vitest'
import {
  PIN_FORMAT_REGEX,
  PolicyEngine,
  PolicyError,
  assertPolicyAllowed,
  hashPin,
  resolveEffectiveSecurityMode,
  suggestWritableWorkspace,
  verifyPin,
  type BridgeConfig,
  type SecurityMode,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

function policyConfig(
  options: { pin?: string } = {},
): ReturnType<typeof makeConfig> {
  return makeConfig((input) => {
    input['defaults'] = { securityMode: 'read-only' }
    input['agents'] = {
      reader: {
        driver: 'claude-code',
        displayName: 'Reader',
        aliases: [],
        enabled: true,
        driverConfig: {},
      },
      writer: {
        driver: 'claude-code',
        displayName: 'Writer',
        aliases: [],
        enabled: true,
        securityMode: 'confirm-write',
        driverConfig: {},
      },
      auto: {
        driver: 'opencode',
        displayName: 'Auto',
        aliases: [],
        enabled: true,
        securityMode: 'auto',
        driverConfig: {},
      },
    }
    input['workspaces'] = {
      docs: {
        path: '/tmp/docs',
        displayName: 'Docs',
        aliases: [],
        securityModeOverrides: { reader: 'auto', auto: 'confirm-write' },
      },
    }
    if (options.pin !== undefined) {
      input['security'] = hashPin(options.pin)
    }
  })
}

describe('PolicyEngine', () => {
  it('applies workspace override > agent > defaults > read-only', () => {
    const config = policyConfig()
    expect(resolveEffectiveSecurityMode(config, 'reader', 'docs')).toBe('auto')
    expect(resolveEffectiveSecurityMode(config, 'reader', null)).toBe(
      'read-only',
    )
    expect(resolveEffectiveSecurityMode(config, 'auto', 'docs')).toBe(
      'confirm-write',
    )
    expect(resolveEffectiveSecurityMode(config, 'auto', null)).toBe('auto')
    expect(resolveEffectiveSecurityMode(config, 'writer', null)).toBe(
      'confirm-write',
    )
  })

  it('falls back to read-only when nothing is configured', () => {
    const config = makeConfig((input) => {
      input['defaults'] = {}
    })
    expect(resolveEffectiveSecurityMode(config, 'claude', null)).toBe(
      'read-only',
    )
  })

  it('allows read-only, confirm-write and auto', () => {
    const engine = new PolicyEngine(policyConfig({ pin: '1234' }))
    expect(engine.isAllowed('read-only')).toBe(true)
    expect(engine.isAllowed('confirm-write')).toBe(true)
    expect(engine.isAllowed('auto')).toBe(true)
  })

  it('fails closed for unknown security modes through the helper and the engine', () => {
    const unknownMode = 'write-everything' as unknown as SecurityMode
    const expectedError = expect.objectContaining({
      code: 'POLICY_UNKNOWN_SECURITY_MODE',
      message: 'Unknown security mode: write-everything',
    })

    expect(() => assertPolicyAllowed(unknownMode)).toThrowError(expectedError)
    expect(() =>
      new PolicyEngine(policyConfig()).assertAllowed(unknownMode),
    ).toThrowError(expectedError)
  })
})

describe('PIN hashing', () => {
  it('accepts exactly 4 digits and rejects other formats', () => {
    expect(PIN_FORMAT_REGEX.test('1234')).toBe(true)
    expect(PIN_FORMAT_REGEX.test('123')).toBe(false)
    expect(PIN_FORMAT_REGEX.test('12345')).toBe(false)
    expect(PIN_FORMAT_REGEX.test('12345678')).toBe(false)
    expect(PIN_FORMAT_REGEX.test('123456789')).toBe(false)
    expect(PIN_FORMAT_REGEX.test('12a4')).toBe(false)
    expect(PIN_FORMAT_REGEX.test(' 1234 ')).toBe(false)
  })

  it('hashes only 4-digit PINs and rejects 3 or 5-8 digits', async () => {
    expect(hashPin('1234').pinHash).toMatch(/^[0-9a-f]{64}$/)
    for (const invalid of ['123', '12345', '12345678']) {
      expect(() => hashPin(invalid)).toThrowError(PolicyError)
    }
    const hashed = hashPin('1234')
    await expect(
      verifyPin('1234', hashed.pinHash, hashed.pinSalt),
    ).resolves.toBe(true)
    await expect(
      verifyPin('12345', hashed.pinHash, hashed.pinSalt),
    ).resolves.toBe(false)
  })

  it('hashes with a random salt and verifies only the right PIN', async () => {
    const first = hashPin('4321')
    const second = hashPin('4321')
    expect(first.pinHash).toMatch(/^[0-9a-f]{64}$/)
    expect(first.pinSalt).toMatch(/^[0-9a-f]{32}$/)
    expect(second.pinSalt).not.toBe(first.pinSalt)
    expect(second.pinHash).not.toBe(first.pinHash)

    await expect(verifyPin('4321', first.pinHash, first.pinSalt)).resolves.toBe(
      true,
    )
    await expect(
      verifyPin(' 4321 ', first.pinHash, first.pinSalt),
    ).resolves.toBe(true)
    await expect(verifyPin('1234', first.pinHash, first.pinSalt)).resolves.toBe(
      false,
    )
    await expect(verifyPin('12', first.pinHash, first.pinSalt)).resolves.toBe(
      false,
    )
    await expect(
      verifyPin('43210', first.pinHash, first.pinSalt),
    ).resolves.toBe(false)
    await expect(verifyPin('4321', 'not-hex', first.pinSalt)).resolves.toBe(
      false,
    )
  })

  it('resolves false for malformed hashes and salts without throwing', async () => {
    const hashed = hashPin('2468')
    await expect(verifyPin('2468', hashed.pinHash, 'not-hex')).resolves.toBe(
      false,
    )
    await expect(verifyPin('2468', hashed.pinHash, '')).resolves.toBe(false)
    await expect(verifyPin('2468', '', hashed.pinSalt)).resolves.toBe(false)
    await expect(verifyPin('2468', hashed.pinHash, '0')).resolves.toBe(false)
    await expect(
      verifyPin('2468', hashed.pinHash.slice(0, 62), hashed.pinSalt),
    ).resolves.toBe(false)
    await expect(
      verifyPin('not-a-pin', hashed.pinHash, hashed.pinSalt),
    ).resolves.toBe(false)
  })

  it('resolves concurrent PIN verifications independently', async () => {
    const first = hashPin('2468')
    const second = hashPin('1357')
    await expect(
      Promise.all([
        verifyPin('2468', first.pinHash, first.pinSalt),
        verifyPin('1357', first.pinHash, first.pinSalt),
        verifyPin('1357', second.pinHash, second.pinSalt),
        verifyPin('0000', second.pinHash, second.pinSalt),
      ]),
    ).resolves.toEqual([true, false, true, false])
  })

  it('uses an explicitly supplied salt deterministically', () => {
    const salt = '00'.repeat(16)
    const a = hashPin('9876', salt)
    const b = hashPin('9876', salt)
    expect(a).toEqual(b)
  })

  it('throws PIN_INVALID_FORMAT for invalid PINs', () => {
    try {
      hashPin('12345')
      expect.unreachable('expected invalid PIN to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(PolicyError)
      expect((error as PolicyError).code).toBe('PIN_INVALID_FORMAT')
      expect((error as PolicyError).message).toBe(
        'PIN must be exactly 4 digits',
      )
    }
  })
})

describe('PolicyEngine PIN helpers', () => {
  it('reports whether a PIN is configured', () => {
    expect(new PolicyEngine(policyConfig()).hasConfiguredPin()).toBe(false)
    expect(
      new PolicyEngine(policyConfig({ pin: '1234' })).hasConfiguredPin(),
    ).toBe(true)
  })

  it('verifies the configured user PIN and fails closed without one', async () => {
    const withPin = new PolicyEngine(policyConfig({ pin: '2468' }))
    await expect(withPin.verifyUserPin('2468')).resolves.toBe(true)
    await expect(withPin.verifyUserPin('1357')).resolves.toBe(false)

    const withoutPin = new PolicyEngine(policyConfig())
    await expect(withoutPin.verifyUserPin('2468')).resolves.toBe(false)
  })
})

type TestAgentMode = 'read-only' | 'confirm-write' | 'auto'

function testAgent(securityMode?: TestAgentMode): Record<string, unknown> {
  return {
    driver: 'claude-code',
    displayName: 'Test Agent',
    aliases: [],
    enabled: true,
    ...(securityMode !== undefined ? { securityMode } : {}),
    driverConfig: {},
  }
}

function testWorkspace(
  path: string,
  displayName: string,
  options: {
    aliases?: string[]
    overrides?: Record<string, TestAgentMode>
  } = {},
): Record<string, unknown> {
  return {
    path,
    displayName,
    aliases: options.aliases ?? [],
    securityModeOverrides: options.overrides ?? {},
  }
}

function suggestionConfig(
  agents: Record<string, unknown>,
  workspaces: Record<string, unknown>,
): BridgeConfig {
  return makeConfig((input) => {
    input['defaults'] = { securityMode: 'read-only' }
    input['agents'] = agents
    input['workspaces'] = workspaces
  })
}

describe('suggestWritableWorkspace', () => {
  it('excludes the current workspace and speaks the first non-empty trimmed alias', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        lab: testWorkspace('/srv/lab', 'Lab', { aliases: ['lab'] }),
        dev: testWorkspace('/srv/dev', 'Development', {
          aliases: ['', '  dev  ', 'other'],
        }),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'lab')).toEqual({
      id: 'dev',
      spokenName: 'dev',
    })
  })

  it('excludes candidates resolving to read-only through workspace, agent or default settings', () => {
    const overrideAndAgentConfig = suggestionConfig(
      { writer: testAgent('confirm-write'), reader: testAgent('read-only') },
      {
        current: testWorkspace('/repo/current', 'Current'),
        overridden: testWorkspace('/repo/overridden', 'Overridden', {
          overrides: { writer: 'read-only' },
        }),
      },
    )
    // Workspace override: the only alternative resolves to read-only.
    expect(
      suggestWritableWorkspace(overrideAndAgentConfig, 'writer', 'current'),
    ).toBeNull()
    // Agent setting: `reader` is read-only everywhere.
    expect(
      suggestWritableWorkspace(overrideAndAgentConfig, 'reader', 'current'),
    ).toBeNull()

    // Default: an agent without a mode inherits the read-only default.
    const defaultConfig = suggestionConfig(
      { unset: testAgent() },
      {
        current: testWorkspace('/repo/current', 'Current'),
        plain: testWorkspace('/repo/plain', 'Plain'),
      },
    )
    expect(
      suggestWritableWorkspace(defaultConfig, 'unset', 'current'),
    ).toBeNull()
  })

  it('prefers confirm-write over auto even when auto comes first in configuration order', () => {
    const config = suggestionConfig(
      { writer: testAgent('read-only') },
      {
        current: testWorkspace('/repo/current', 'Current'),
        autoFirst: testWorkspace('/repo/auto', 'Auto', {
          overrides: { writer: 'auto' },
        }),
        confirmSecond: testWorkspace('/repo/confirm', 'Confirm', {
          overrides: { writer: 'confirm-write' },
        }),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'current')).toEqual({
      id: 'confirmSecond',
      spokenName: 'Confirm',
    })
  })

  it('prefers equal, ancestor or descendant paths over unrelated paths', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        current: testWorkspace('/repo/app', 'App'),
        unrelated: testWorkspace('/other/thing', 'Unrelated'),
        descendant: testWorkspace('/repo/app/packages/core', 'Core'),
        ancestor: testWorkspace('/repo', 'Repo'),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'current')).toEqual({
      id: 'descendant',
      spokenName: 'Core',
    })
  })

  it('does not treat a shared string prefix as a path relationship', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        current: testWorkspace('/repo/app', 'App'),
        prefixTwin: testWorkspace('/repo/app2', 'App Two'),
        descendant: testWorkspace('/repo/app/sub', 'Sub'),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'current')).toEqual({
      id: 'descendant',
      spokenName: 'Sub',
    })
  })

  it('falls back to configuration order when mode and relationship tie', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        current: testWorkspace('/repo/current', 'Current'),
        first: testWorkspace('/elsewhere/first', 'First'),
        second: testWorkspace('/elsewhere/second', 'Second'),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'current')).toEqual({
      id: 'first',
      spokenName: 'First',
    })
  })

  it('falls back to the trimmed display name when aliases are empty', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        current: testWorkspace('/repo/current', 'Current'),
        named: testWorkspace('/repo/named', '  Named Workspace  ', {
          aliases: ['   ', ''],
        }),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', 'current')).toEqual({
      id: 'named',
      spokenName: 'Named Workspace',
    })
  })

  it('returns null when there is no eligible alternative', () => {
    const onlyCurrent = suggestionConfig(
      { writer: testAgent('confirm-write') },
      { current: testWorkspace('/repo/current', 'Current') },
    )
    expect(
      suggestWritableWorkspace(onlyCurrent, 'writer', 'current'),
    ).toBeNull()

    const onlyReadOnly = suggestionConfig(
      { writer: testAgent('read-only') },
      {
        current: testWorkspace('/repo/current', 'Current'),
        docs: testWorkspace('/repo/docs', 'Docs'),
      },
    )
    expect(
      suggestWritableWorkspace(onlyReadOnly, 'writer', 'current'),
    ).toBeNull()
  })

  it('handles a null or missing current workspace without throwing', () => {
    const config = suggestionConfig(
      { writer: testAgent('confirm-write') },
      {
        first: testWorkspace('/repo/first', 'First'),
        second: testWorkspace('/repo/second', 'Second'),
      },
    )

    expect(suggestWritableWorkspace(config, 'writer', null)).toEqual({
      id: 'first',
      spokenName: 'First',
    })
    expect(suggestWritableWorkspace(config, 'writer', 'missing')).toEqual({
      id: 'first',
      spokenName: 'First',
    })
  })
})
