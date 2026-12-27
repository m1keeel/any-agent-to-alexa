import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import {
  AcpDriver,
  ANTIGRAVITY_MINIMUM_VERSION,
  AntigravityConfigSchema,
  AntigravityDriver,
  assertAntigravityVersion,
  buildAntigravityAcpArgs,
  buildAntigravityEnv,
  classifyAntigravityNotice,
  classifyAntigravityRpcError,
  compareAntigravityVersions,
  detectAntigravityVersion,
  isCompatibleAntigravityAcpHandshake,
  isSupportedAntigravityVersion,
  parseAntigravityVersion,
  resolveAntigravityBinary,
} from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/antigravity-mock.mjs', import.meta.url),
)
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-antigravity-'))
  dirs.push(dir)
  return dir
}

function executableCopy(destination: string): string {
  mkdirSync(join(destination, '..'), { recursive: true })
  copyFileSync(fixture, destination)
  chmodSync(destination, 0o755)
  return destination
}

function newLogPath(): string {
  return join(tempDir(), 'agy.log')
}

function readLog(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) {
    return []
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function loggedRequests(
  path: string,
  method?: string,
): Array<Record<string, unknown>> {
  return readLog(path).filter(
    (entry) =>
      entry['event'] === 'request' &&
      (method === undefined || entry['method'] === method),
  )
}

function loggedAcpSpawns(path: string): Array<Record<string, unknown>> {
  return readLog(path).filter(
    (entry) =>
      entry['event'] === 'spawn' &&
      Array.isArray(entry['argv']) &&
      (entry['argv'] as unknown[]).includes('acp'),
  )
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'antigravity-run-1',
    prompt: 'hello antigravity',
    securityMode: 'read-only',
    ...overrides,
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for Antigravity event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

async function collect(
  prompt: string,
  overrides: Partial<RunInput> = {},
  config: Record<string, unknown> = {},
): Promise<{
  events: NormalizedEvent[]
  logPath: string
  handle: Awaited<ReturnType<AntigravityDriver['startRun']>>
}> {
  const logPath = newLogPath()
  const events: NormalizedEvent[] = []
  const driver = new AntigravityDriver()
  const { env: rawEnv, ...restConfig } = config
  const configEnv =
    rawEnv !== null && typeof rawEnv === 'object' && !Array.isArray(rawEnv)
      ? (rawEnv as Record<string, string>)
      : {}
  const handle = await driver.startRun(
    input({ prompt, ...overrides }),
    {
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
      ...restConfig,
      env: { AGY_MOCK_LOG: logPath, ...configEnv },
    },
    (event) => events.push(event),
  )
  return { events, logPath, handle }
}

describe('Antigravity version and binary helpers', () => {
  it('parses, compares and gates versions on 1.5.5', () => {
    expect(ANTIGRAVITY_MINIMUM_VERSION).toEqual({
      major: 1,
      minor: 5,
      patch: 5,
    })
    expect(parseAntigravityVersion('agy 1.5.32')).toEqual({
      major: 1,
      minor: 5,
      patch: 32,
    })
    expect(parseAntigravityVersion('not a version')).toBeNull()
    expect(
      compareAntigravityVersions(
        { major: 1, minor: 5, patch: 6 },
        ANTIGRAVITY_MINIMUM_VERSION,
      ),
    ).toBeGreaterThan(0)
    expect(
      compareAntigravityVersions(
        { major: 1, minor: 5, patch: 4 },
        ANTIGRAVITY_MINIMUM_VERSION,
      ),
    ).toBeLessThan(0)
    expect(
      isSupportedAntigravityVersion({ major: 1, minor: 5, patch: 4 }),
    ).toBe(false)
    expect(
      isSupportedAntigravityVersion({ major: 1, minor: 5, patch: 5 }),
    ).toBe(true)
    expect(
      isSupportedAntigravityVersion({ major: 1, minor: 5, patch: 32 }),
    ).toBe(true)
  })

  it('detects versions and rejects malformed, unsupported and missing binaries', async () => {
    await expect(detectAntigravityVersion(fixture)).resolves.toMatchObject({
      ok: true,
      version: '1.5.32',
    })
    await expect(
      detectAntigravityVersion(fixture, {
        env: { AGY_MOCK_VERSION: '1.5.4' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_UNSUPPORTED',
      version: '1.5.4',
    })
    await expect(
      detectAntigravityVersion(fixture, {
        env: { AGY_MOCK_VERSION: 'nope' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
    })
    await expect(
      detectAntigravityVersion(fixture, {
        env: {
          AGY_MOCK_VERSION_EXIT_CODE: '1',
          AGY_MOCK_VERSION_ERROR: 'version probe failed',
        },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
      message: 'version probe failed',
    })
    const timedOut = await detectAntigravityVersion(fixture, {
      env: { AGY_MOCK_VERSION_HANG: '1' },
      timeoutMs: 100,
    })
    expect(timedOut).toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_DETECTION_FAILED',
    })
    expect(timedOut.message).toContain('timed out')
    await expect(
      detectAntigravityVersion('/missing/agy'),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_BINARY_NOT_FOUND',
    })
    await expect(assertAntigravityVersion(fixture)).resolves.toMatchObject({
      version: '1.5.32',
    })
    await expect(
      assertAntigravityVersion(fixture, {
        env: { AGY_MOCK_VERSION: '1.5.4' },
      }),
    ).rejects.toMatchObject({ code: 'ANTIGRAVITY_VERSION_UNSUPPORTED' })
  })

  it('resolves PATH, standard POSIX locations and Windows install paths', () => {
    const pathDir = tempDir()
    executableCopy(join(pathDir, 'agy'))
    expect(
      resolveAntigravityBinary('agy', { PATH: pathDir }, tempDir(), 'linux'),
    ).toBe('agy')

    const localHome = tempDir()
    const localBinary = executableCopy(join(localHome, '.local', 'bin', 'agy'))
    expect(
      resolveAntigravityBinary('agy', { PATH: '' }, localHome, 'darwin'),
    ).toBe(localBinary)

    const geminiHome = tempDir()
    const geminiBinary = executableCopy(
      join(geminiHome, '.gemini', 'bin', 'agy'),
    )
    expect(
      resolveAntigravityBinary('agy', { PATH: '' }, geminiHome, 'darwin'),
    ).toBe(geminiBinary)

    const windowsHome = tempDir()
    const localAppData = join(windowsHome, 'AppData', 'Local')
    const windowsBinary = executableCopy(
      join(localAppData, 'agy', 'bin', 'agy.exe'),
    )
    expect(
      resolveAntigravityBinary(
        'agy',
        { PATH: '', LOCALAPPDATA: localAppData },
        windowsHome,
        'win32',
      ),
    ).toBe(windowsBinary)

    const windowsPathDir = tempDir()
    copyFileSync(fixture, join(windowsPathDir, 'agy.exe'))
    expect(
      resolveAntigravityBinary(
        'agy',
        { PATH: windowsPathDir },
        tempDir(),
        'win32',
      ),
    ).toBe('agy')

    const inheritedLocalAppData = tempDir()
    const inheritedBinary = executableCopy(
      join(inheritedLocalAppData, 'agy', 'bin', 'agy.exe'),
    )
    const previousLocalAppData = process.env['LOCALAPPDATA']
    process.env['LOCALAPPDATA'] = inheritedLocalAppData
    try {
      expect(
        resolveAntigravityBinary('agy', { PATH: '' }, tempDir(), 'win32'),
      ).toBe(inheritedBinary)
    } finally {
      if (previousLocalAppData === undefined) {
        delete process.env['LOCALAPPDATA']
      } else {
        process.env['LOCALAPPDATA'] = previousLocalAppData
      }
    }

    expect(
      resolveAntigravityBinary(
        'definitely-missing-agy',
        { PATH: '' },
        tempDir(),
        'linux',
      ),
    ).toBe('definitely-missing-agy')
  })

  it('builds env with auto-update disabled and scrubs win32 alternate-case keys', () => {
    const env = buildAntigravityEnv(
      {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
        AGY_EXTRA: 'kept',
      },
      'linux',
    )
    expect(env['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true')
    expect(env['AGY_EXTRA']).toBe('kept')

    const alternateKey = 'Agy_Cli_Disable_Auto_Update'
    const configuredKey = 'aGy_cLi_dIsAbLe_AuTo_UpDaTe'
    const previous = process.env[alternateKey]
    process.env[alternateKey] = 'false'
    try {
      const windowsEnv = buildAntigravityEnv(
        { [configuredKey]: 'false' },
        'win32',
      )
      expect(windowsEnv['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true')
      expect(
        Object.keys(windowsEnv).filter(
          (key) => key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE',
        ),
      ).toEqual(['AGY_CLI_DISABLE_AUTO_UPDATE'])
    } finally {
      if (previous === undefined) {
        delete process.env[alternateKey]
      } else {
        process.env[alternateKey] = previous
      }
    }
  })
})

describe('Antigravity config and argument construction', () => {
  it('applies defaults and rejects invalid effort, binary and legacy keys', () => {
    expect(AntigravityConfigSchema.parse({})).toEqual({
      agyBinary: 'agy',
      sandbox: false,
      addDirs: [],
      acpInitTimeoutMs: 15000,
      requireMidRunPin: false,
      keepAliveMs: 120000,
      mcpServers: [],
    })
    expect(
      AntigravityConfigSchema.parse({
        model: 'agy-pro',
        effort: 'xhigh',
        sandbox: true,
        agent: 'planner',
        addDirs: ['/tmp/a'],
        env: { FOO: 'bar' },
        acpInitTimeoutMs: 20000,
        requireMidRunPin: true,
        mcpServers: [
          {
            name: 'fs',
            command: '/bin/fs',
            args: ['--stdio'],
          },
        ],
      }),
    ).toMatchObject({
      model: 'agy-pro',
      effort: 'xhigh',
      sandbox: true,
      agent: 'planner',
      addDirs: ['/tmp/a'],
      env: { FOO: 'bar' },
      acpInitTimeoutMs: 20000,
      requireMidRunPin: true,
      mcpServers: [{ name: 'fs', command: '/bin/fs', args: ['--stdio'] }],
    })
    expect(
      AntigravityConfigSchema.safeParse({ effort: 'extreme' }).success,
    ).toBe(false)
    expect(AntigravityConfigSchema.safeParse({ agyBinary: '' }).success).toBe(
      false,
    )
    expect(
      AntigravityConfigSchema.safeParse({ pauseOnWriteInConfirmMode: true })
        .success,
    ).toBe(false)
  })

  it('adds --dangerously-skip-permissions only in auto mode', () => {
    const base = AntigravityConfigSchema.parse({})
    expect(buildAntigravityAcpArgs('read-only', base)).toEqual(['acp'])
    expect(buildAntigravityAcpArgs('confirm-write', base)).toEqual(['acp'])
    expect(buildAntigravityAcpArgs('auto', base)).toEqual([
      'acp',
      '--dangerously-skip-permissions',
    ])

    const configured = AntigravityConfigSchema.parse({
      sandbox: true,
      agent: 'planner',
      addDirs: ['/tmp/a', '/tmp/b'],
    })
    expect(buildAntigravityAcpArgs('read-only', configured)).toEqual([
      'acp',
      '--sandbox',
      '--agent',
      'planner',
      '--add-dir',
      '/tmp/a',
      '--add-dir',
      '/tmp/b',
    ])
    expect(buildAntigravityAcpArgs('auto', configured)).toEqual([
      'acp',
      '--dangerously-skip-permissions',
      '--sandbox',
      '--agent',
      'planner',
      '--add-dir',
      '/tmp/a',
      '--add-dir',
      '/tmp/b',
    ])
  })

  it('validates the Antigravity ACP handshake compatibility helper', () => {
    const compatible = {
      ok: true,
      detail: 'ok',
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.32' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {} },
      },
    }
    expect(isCompatibleAntigravityAcpHandshake(compatible)).toBe(true)
    expect(
      isCompatibleAntigravityAcpHandshake({
        ...compatible,
        agentInfo: { name: 'Other' },
      }),
    ).toBe(false)
    expect(
      isCompatibleAntigravityAcpHandshake({
        ...compatible,
        protocolVersion: 0,
      }),
    ).toBe(false)
    expect(
      isCompatibleAntigravityAcpHandshake({
        ...compatible,
        agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      }),
    ).toBe(false)
    expect(
      isCompatibleAntigravityAcpHandshake({
        ...compatible,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: false },
        },
      }),
    ).toBe(false)
  })
})

describe('AntigravityDriver inspect and healthcheck', () => {
  it('reports missing binaries, unsupported versions and healthy handshakes', async () => {
    const driver = new AntigravityDriver({
      homeDir: tempDir(),
      platform: 'linux',
    })
    await expect(
      driver.inspect({ agyBinary: '/missing/agy' }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_BINARY_NOT_FOUND',
    })
    await expect(
      driver.inspect({
        agyBinary: fixture,
        env: { AGY_MOCK_VERSION: '1.5.4' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_UNSUPPORTED',
      version: '1.5.4',
    })
    await expect(driver.inspect({ agyBinary: fixture })).resolves.toMatchObject(
      {
        ok: true,
        version: '1.5.32',
        transport: 'acp',
      },
    )

    const health = await driver.healthcheck({
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
    })
    expect(health.ok).toBe(true)
    expect(health.detail).toContain('binary=')
    expect(health.detail).toContain('version=1.5.32')
    expect(health.detail).toContain('transport=acp')
    expect(health.detail).toContain('ACP initialize handshake succeeded')
  })

  it('fails healthcheck when initialize violates Antigravity compatibility', async () => {
    const driver = new AntigravityDriver()
    await expect(
      driver.healthcheck({
        agyBinary: fixture,
        acpInitTimeoutMs: 3000,
        env: { AGY_MOCK_INIT_MODE: 'non-antigravity' },
      }),
    ).resolves.toMatchObject({ ok: false })
    const nonAntigravity = await driver.healthcheck({
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
      env: { AGY_MOCK_INIT_MODE: 'non-antigravity' },
    })
    expect(nonAntigravity.detail).toContain('Antigravity ACP Server')

    const missingLoad = await driver.healthcheck({
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
      env: { AGY_MOCK_INIT_MODE: 'missing-load' },
    })
    expect(missingLoad.ok).toBe(false)
    expect(missingLoad.detail).toContain('loadSession')

    const missingResume = await driver.healthcheck({
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
      env: { AGY_MOCK_INIT_MODE: 'missing-resume' },
    })
    expect(missingResume.ok).toBe(false)
    expect(missingResume.detail).toContain('resume')

    const protocolZero = await driver.healthcheck({
      agyBinary: fixture,
      acpInitTimeoutMs: 3000,
      env: { AGY_MOCK_INIT_MODE: 'protocol-zero' },
    })
    expect(protocolZero.ok).toBe(false)
    expect(protocolZero.detail).toContain('protocolVersion')
  })

  it('threads injected env and platform into resolution, version detection and runs', async () => {
    const binDir = tempDir()
    executableCopy(join(binDir, 'agy'))
    const originalPath = process.env['PATH'] ?? ''
    const driver = new AntigravityDriver({
      env: { PATH: `${binDir}:${originalPath}` },
      homeDir: tempDir(),
      platform: 'linux',
    })

    await expect(driver.inspect({ agyBinary: 'agy' })).resolves.toMatchObject({
      ok: true,
      version: '1.5.32',
    })
    await expect(
      driver.inspect({
        agyBinary: 'agy',
        env: { AGY_MOCK_VERSION: '1.5.4' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'ANTIGRAVITY_VERSION_UNSUPPORTED',
      version: '1.5.4',
    })
    await expect(
      driver.healthcheck({ agyBinary: 'agy', acpInitTimeoutMs: 3000 }),
    ).resolves.toMatchObject({ ok: true })

    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'hello', securityMode: 'auto' }),
      { agyBinary: 'agy', acpInitTimeoutMs: 3000 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Antigravity answer',
    })
  })

  it('forwards keepAliveMs to the ACP driver', async () => {
    const spy = vi
      .spyOn(AcpDriver.prototype, 'startRun')
      .mockResolvedValue({ cancel: async () => undefined })
    try {
      const driver = new AntigravityDriver()
      await driver.startRun(
        input({ securityMode: 'auto' }),
        { agyBinary: fixture, keepAliveMs: 4321 },
        () => undefined,
      )
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ keepAliveMs: 4321 }),
        expect.any(Function),
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses to start below the version floor', async () => {
    const driver = new AntigravityDriver()
    await expect(
      driver.startRun(
        input(),
        {
          agyBinary: fixture,
          env: { AGY_MOCK_VERSION: '1.5.4' },
        },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'ANTIGRAVITY_VERSION_UNSUPPORTED' })
  })
})

describe('AntigravityDriver security modes and ACP dialect', () => {
  it('read-only requests plan mode, allows reads and never skips permissions', async () => {
    const { events, logPath } = await collect(
      'please read the file',
      { securityMode: 'read-only' },
      { sandbox: false },
    )
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Read decision allow-once',
    })
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    const spawn = loggedAcpSpawns(logPath)[0]
    expect(spawn?.['argv']).not.toContain('--dangerously-skip-permissions')
    expect(spawn?.['argv']).not.toContain('--sandbox')
    const modeRequests = loggedRequests(logPath, 'session/set_config_option')
    expect(modeRequests).toContainEqual({
      event: 'request',
      method: 'session/set_config_option',
      params: {
        sessionId: 'agy-session-1',
        configId: 'mode',
        value: 'plan',
      },
    })
  })

  it('read-only supports session/set_mode when modes are advertised', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'read-only' },
      { env: { AGY_MOCK_MODE_STYLE: 'modes' } },
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(loggedRequests(logPath, 'session/set_mode')).toContainEqual({
      event: 'request',
      method: 'session/set_mode',
      params: { sessionId: 'agy-session-1', modeId: 'plan' },
    })
    expect(
      loggedRequests(logPath, 'session/set_config_option').some(
        (entry) =>
          (entry['params'] as Record<string, unknown>)['configId'] === 'mode',
      ),
    ).toBe(false)
  })

  it('read-only rejects write permissions and emits needs_approval', async () => {
    const { events, logPath } = await collect('please write the file', {
      securityMode: 'read-only',
    })
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))

    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: '900',
      summary: 'Edit file',
    })
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision reject-once',
    })
    expect(loggedAcpSpawns(logPath)[0]?.['argv']).not.toContain(
      '--dangerously-skip-permissions',
    )
  })

  it.each([
    ['unprompted write_file', 'guard-write', 'Write file'],
    ['unprompted replace', 'guard-replace', 'Replace file'],
    ['unprompted raw name', 'call-guard', 'step: rm -rf build'],
  ])(
    'fails closed on %s tool calls in read-only mode',
    async (prompt, approvalId, summary) => {
      const { events } = await collect(prompt, { securityMode: 'read-only' })
      await waitFor(() =>
        events.some((event) => event.type === 'needs_approval'),
      )
      expect(events.find((event) => event.type === 'needs_approval')).toEqual({
        type: 'needs_approval',
        approvalId,
        summary,
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(events.some(settled)).toBe(false)
    },
  )

  it('allows safe read-only shell commands and permissions in plan mode', async () => {
    const update = await collect('unprompted run', {
      securityMode: 'read-only',
    })
    await waitFor(() => update.events.some(settled))
    expect(update.events.some((event) => event.type === 'needs_approval')).toBe(
      false,
    )
    expect(update.events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Safe command completed',
    })
    expect(
      update.events.find((event) => event.type === 'progress'),
    ).toMatchObject({
      toolName: 'execute',
      target: 'git status',
      targetKind: 'command',
    })

    const permission = await collect('permission safe command', {
      securityMode: 'read-only',
    })
    await waitFor(() => permission.events.some(settled))
    expect(
      permission.events.some((event) => event.type === 'needs_approval'),
    ).toBe(false)
    expect(
      permission.events.find((event) => event.type === 'completed'),
    ).toEqual({
      type: 'completed',
      rawText: 'Safe command decision allow-once',
    })
  })

  it('fails closed on unsafe shell commands and permissions in read-only mode', async () => {
    const update = await collect('unprompted unsafe run', {
      securityMode: 'read-only',
    })
    await waitFor(() =>
      update.events.some((event) => event.type === 'needs_approval'),
    )
    expect(
      update.events.find((event) => event.type === 'needs_approval'),
    ).toEqual({
      type: 'needs_approval',
      approvalId: 'guard-unsafe-run',
      summary: 'run_command',
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(update.events.some(settled)).toBe(false)

    const permission = await collect('permission unsafe command', {
      securityMode: 'read-only',
    })
    await waitFor(() =>
      permission.events.some((event) => event.type === 'needs_approval'),
    )
    expect(
      permission.events.find((event) => event.type === 'needs_approval'),
    ).toEqual({
      type: 'needs_approval',
      approvalId: '900',
      summary: 'run_command',
    })
    await waitFor(() => permission.events.some(settled))
    expect(
      permission.events.find((event) => event.type === 'completed'),
    ).toMatchObject({
      rawText: 'Unsafe command decision reject-once',
    })
  })

  it('confirm-write requests default mode and auto-allows after pre-flight PIN', async () => {
    const { events, logPath } = await collect(
      'please write the file',
      { securityMode: 'confirm-write' },
      { env: { AGY_MOCK_INITIAL_MODE: 'plan' } },
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    expect(loggedAcpSpawns(logPath)[0]?.['argv']).not.toContain(
      '--dangerously-skip-permissions',
    )
    expect(loggedRequests(logPath, 'session/set_config_option')).toContainEqual(
      {
        event: 'request',
        method: 'session/set_config_option',
        params: {
          sessionId: 'agy-session-1',
          configId: 'mode',
          value: 'default',
        },
      },
    )
  })

  it('confirm-write honors requireMidRunPin through respondApproval', async () => {
    const logPath = newLogPath()
    const events: NormalizedEvent[] = []
    const driver = new AntigravityDriver()
    const handle = await driver.startRun(
      input({ prompt: 'please write the file', securityMode: 'confirm-write' }),
      {
        agyBinary: fixture,
        acpInitTimeoutMs: 3000,
        requireMidRunPin: true,
        env: { AGY_MOCK_LOG: logPath, AGY_MOCK_INITIAL_MODE: 'plan' },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: '900',
      summary: 'Edit file',
    })
    expect(events.some(settled)).toBe(false)
    expect(loggedAcpSpawns(logPath)[0]?.['argv']).not.toContain(
      '--dangerously-skip-permissions',
    )
    expect(loggedRequests(logPath, 'session/set_config_option')).toContainEqual(
      {
        event: 'request',
        method: 'session/set_config_option',
        params: {
          sessionId: 'agy-session-1',
          configId: 'mode',
          value: 'default',
        },
      },
    )

    await handle.respondApproval?.('900', true)
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
  })

  it('auto passes --dangerously-skip-permissions and auto-allows permission requests', async () => {
    const { events, logPath } = await collect(
      'please write the file',
      { securityMode: 'auto' },
      { env: { AGY_MOCK_INITIAL_MODE: 'plan' } },
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Decision allow-once',
    })
    expect(events.some((event) => event.type === 'needs_approval')).toBe(false)
    const argv = loggedAcpSpawns(logPath)[0]?.['argv'] as unknown[]
    expect(argv).toContain('--dangerously-skip-permissions')
    expect(argv).not.toContain('--sandbox')
    expect(loggedRequests(logPath, 'session/set_config_option')).toContainEqual(
      {
        event: 'request',
        method: 'session/set_config_option',
        params: {
          sessionId: 'agy-session-1',
          configId: 'mode',
          value: 'default',
        },
      },
    )
  })

  it('forwards sandbox, agent and addDirs flags to agy acp', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'read-only' },
      {
        sandbox: true,
        agent: 'planner',
        addDirs: ['/tmp/extra-one', '/tmp/extra-two'],
      },
    )
    await waitFor(() => events.some(settled))
    const argv = loggedAcpSpawns(logPath)[0]?.['argv'] as unknown[]
    expect(argv).toEqual([
      'acp',
      '--sandbox',
      '--agent',
      'planner',
      '--add-dir',
      '/tmp/extra-one',
      '--add-dir',
      '/tmp/extra-two',
    ])
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Antigravity answer',
    })
  })
})

describe('AntigravityDriver model, effort, session and errors', () => {
  it('applies model and effort using refreshed configOptions after a model switch', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'auto' },
      { model: 'agy-pro', effort: 'high' },
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Antigravity answer',
    })
    const configRequests = loggedRequests(
      logPath,
      'session/set_config_option',
    ).map((entry) => entry['params'])
    expect(configRequests).toContainEqual({
      sessionId: 'agy-session-1',
      configId: 'model',
      value: 'agy-pro',
    })
    expect(configRequests).toContainEqual({
      sessionId: 'agy-session-1',
      configId: 'thought_level',
      value: 'high',
    })
  })

  it('falls back to session/set_model when models are advertised without a config option', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        model: 'agy-pro',
        effort: 'high',
        env: { AGY_MOCK_MODEL_STYLE: 'models' },
      },
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(loggedRequests(logPath, 'session/set_model')).toContainEqual({
      event: 'request',
      method: 'session/set_model',
      params: { sessionId: 'agy-session-1', modelId: 'agy-pro' },
    })
    expect(loggedRequests(logPath, 'session/set_config_option')).toContainEqual(
      {
        event: 'request',
        method: 'session/set_config_option',
        params: {
          sessionId: 'agy-session-1',
          configId: 'thought_level',
          value: 'high',
        },
      },
    )
  })

  it('matches grouped ACP v1 config options for mode, model and effort', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'read-only' },
      {
        model: 'agy-pro',
        effort: 'high',
        env: { AGY_MOCK_GROUPED_OPTIONS: '1' },
      },
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    const configRequests = loggedRequests(
      logPath,
      'session/set_config_option',
    ).map((entry) => entry['params'])
    expect(configRequests).toContainEqual({
      sessionId: 'agy-session-1',
      configId: 'mode',
      value: 'plan',
    })
    expect(configRequests).toContainEqual({
      sessionId: 'agy-session-1',
      configId: 'model',
      value: 'agy-pro',
    })
    expect(configRequests).toContainEqual({
      sessionId: 'agy-session-1',
      configId: 'thought_level',
      value: 'high',
    })
  })

  it('preserves auth, verification and internal session config errors', async () => {
    const auth = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        model: 'agy-pro',
        env: {
          AGY_MOCK_CONFIG_TARGET: 'model',
          AGY_MOCK_CONFIG_ERROR_CODE: '-32000',
          AGY_MOCK_CONFIG_ERROR_MESSAGE: 'Authentication required',
        },
      },
    )
    await waitFor(() => auth.events.some(settled))
    const authError = auth.events.find((event) => event.type === 'error')
    expect(authError).toMatchObject({
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      recoverable: true,
    })
    expect((authError as { message: string }).message).toContain('agy login')

    const verify = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        model: 'agy-pro',
        env: {
          AGY_MOCK_CONFIG_TARGET: 'model',
          AGY_MOCK_CONFIG_ERROR_CODE: '-32603',
          AGY_MOCK_CONFIG_ERROR_MESSAGE: 'VALIDATION_REQUIRED',
        },
      },
    )
    await waitFor(() => verify.events.some(settled))
    expect(verify.events.find((event) => event.type === 'error')).toMatchObject(
      {
        code: 'ANTIGRAVITY_VERIFICATION_REQUIRED',
        recoverable: true,
      },
    )

    const internal = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        model: 'agy-pro',
        env: {
          AGY_MOCK_CONFIG_TARGET: 'model',
          AGY_MOCK_CONFIG_ERROR_CODE: '-32603',
          AGY_MOCK_CONFIG_ERROR_MESSAGE: 'Internal failure',
        },
      },
    )
    await waitFor(() => internal.events.some(settled))
    const internalError = internal.events.find(
      (event) => event.type === 'error',
    )
    expect(internalError).toMatchObject({
      code: 'ACP_RPC_ERROR',
      recoverable: false,
    })
    expect((internalError as { message: string }).message).toContain(
      'Internal failure',
    )
  })

  it('does not hang or rewrite errors when the child exits during mode setup', async () => {
    const { events } = await collect(
      'hello',
      { securityMode: 'read-only' },
      {
        model: 'agy-pro',
        env: {
          AGY_MOCK_CONFIG_TARGET: 'mode',
          AGY_MOCK_EXIT_ON_CONFIG: '1',
        },
      },
    )
    await waitFor(() => events.some(settled))
    const errors = events.filter(
      (event): event is Extract<NormalizedEvent, { type: 'error' }> =>
        event.type === 'error',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      code: 'ACP_EXIT_1',
      recoverable: false,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      errors.some(
        (event) =>
          event.code === 'ANTIGRAVITY_MODEL_INVALID' ||
          event.code === 'ANTIGRAVITY_OPTION_UNSUPPORTED',
      ),
    ).toBe(false)

    const modelCrash = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        model: 'agy-pro',
        env: {
          AGY_MOCK_CONFIG_TARGET: 'model',
          AGY_MOCK_EXIT_ON_CONFIG: '1',
        },
      },
    )
    await waitFor(() => modelCrash.events.some(settled))
    expect(
      modelCrash.events.find((event) => event.type === 'error'),
    ).toMatchObject({
      code: 'ACP_EXIT_1',
      recoverable: false,
    })
  })

  it('rethrows -32000 mode configuration errors instead of swallowing them', async () => {
    const { events } = await collect(
      'hello',
      { securityMode: 'read-only' },
      {
        env: {
          AGY_MOCK_CONFIG_TARGET: 'mode',
          AGY_MOCK_CONFIG_ERROR_CODE: '-32000',
          AGY_MOCK_CONFIG_ERROR_MESSAGE: 'Authentication required',
        },
      },
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      recoverable: true,
    })
  })

  it('fails clearly on rejected model and unsupported or rejected effort', async () => {
    const badModel = await collect(
      'hello',
      { securityMode: 'auto' },
      { model: 'bogus-model' },
    )
    await waitFor(() => badModel.events.some(settled))
    expect(
      badModel.events.find((event) => event.type === 'error'),
    ).toMatchObject({
      code: 'ANTIGRAVITY_MODEL_INVALID',
      recoverable: true,
    })

    const unsupported = await collect(
      'hello',
      { securityMode: 'auto' },
      { effort: 'max' },
    )
    await waitFor(() => unsupported.events.some(settled))
    expect(
      unsupported.events.find((event) => event.type === 'error'),
    ).toMatchObject({
      code: 'ANTIGRAVITY_OPTION_UNSUPPORTED',
      recoverable: true,
    })

    const rejected = await collect(
      'hello',
      { securityMode: 'auto' },
      {
        effort: 'low',
        env: { AGY_MOCK_REJECT_EFFORT: '1' },
      },
    )
    await waitFor(() => rejected.events.some(settled))
    expect(
      rejected.events.find((event) => event.type === 'error'),
    ).toMatchObject({
      code: 'ANTIGRAVITY_OPTION_UNSUPPORTED',
      recoverable: true,
    })
  })

  it('uses session/resume when the server advertises an object capability', async () => {
    const { events, logPath } = await collect(
      'resume please',
      {
        securityMode: 'auto',
        externalSessionId: 'existing-agy-session',
      },
      {},
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'session_bound')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Antigravity answer',
    })
    expect(loggedRequests(logPath, 'session/resume')).toHaveLength(1)
    expect(loggedRequests(logPath, 'session/load')).toHaveLength(0)
  })

  it('falls back to session/new when resume reports a missing session', async () => {
    const { events, logPath } = await collect(
      'hello',
      { securityMode: 'auto', externalSessionId: 'stale-session' },
      { env: { AGY_MOCK_RESUME_ERROR_CODE: '-32602' } },
    )
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'session_bound')).toEqual({
      type: 'session_bound',
      externalSessionId: 'agy-session-1',
    })
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText: 'Antigravity answer',
    })
    expect(loggedRequests(logPath, 'session/resume')).toHaveLength(1)
    expect(loggedRequests(logPath, 'session/new')).toHaveLength(1)
    expect(loggedRequests(logPath, 'session/load')).toHaveLength(0)
  })

  it('fails closed on resume auth errors instead of creating a new session', async () => {
    const logPath = newLogPath()
    const events: NormalizedEvent[] = []
    const driver = new AntigravityDriver()
    await driver.startRun(
      input({
        prompt: 'hello',
        securityMode: 'auto',
        externalSessionId: 'existing-session',
      }),
      {
        agyBinary: fixture,
        acpInitTimeoutMs: 3000,
        env: {
          AGY_MOCK_LOG: logPath,
          AGY_MOCK_RESUME_ERROR_CODE: '-32000',
          AGY_MOCK_RESUME_ERROR_MESSAGE: 'Authentication required',
        },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      recoverable: true,
    })
    expect(loggedRequests(logPath, 'session/resume')).toHaveLength(1)
    expect(loggedRequests(logPath, 'session/new')).toHaveLength(0)
  })

  it('normalizes PascalCase rawInput keys and execute tool naming', async () => {
    const { events } = await collect('tool progress', { securityMode: 'auto' })
    await waitFor(() => events.some(settled))
    const progress = events.filter(
      (event): event is Extract<NormalizedEvent, { type: 'progress' }> =>
        event.type === 'progress',
    )
    expect(progress).toHaveLength(6)
    expect(progress.map((event) => [event.toolName, event.summary])).toEqual([
      ['execute', 'git status --short'],
      ['execute', 'pwd'],
      ['execute', 'execute: git diff --stat'],
      ['read', 'read: /repo/src/index.ts'],
      ['read', 'read: src/target.ts'],
      ['search', 'search: TODO'],
    ])
  })

  it('classifies auth, quota, verification, model and provider notices', async () => {
    const auth = await collect('auth rpc', { securityMode: 'auto' })
    await waitFor(() => auth.events.some(settled))
    expect(auth.events.find((event) => event.type === 'error')).toMatchObject({
      code: 'ANTIGRAVITY_AUTH_REQUIRED',
      recoverable: true,
    })

    const quota = await collect('quota notice', { securityMode: 'auto' })
    await waitFor(() => quota.events.some(settled))
    const quotaError = quota.events.find((event) => event.type === 'error')
    expect(quotaError).toMatchObject({
      code: 'ANTIGRAVITY_QUOTA_EXCEEDED',
      recoverable: true,
    })
    expect((quotaError as { message: string }).message).toContain('agy usage')

    const verify = await collect('verify notice', { securityMode: 'auto' })
    await waitFor(() => verify.events.some(settled))
    expect(verify.events.find((event) => event.type === 'error')).toMatchObject(
      {
        code: 'ANTIGRAVITY_VERIFICATION_REQUIRED',
        recoverable: true,
      },
    )

    const model = await collect('model notice', { securityMode: 'auto' })
    await waitFor(() => model.events.some(settled))
    expect(model.events.find((event) => event.type === 'error')).toMatchObject({
      code: 'ANTIGRAVITY_MODEL_INVALID',
      recoverable: true,
    })

    const executor = await collect('executor notice', { securityMode: 'auto' })
    await waitFor(() => executor.events.some(settled))
    const executorError = executor.events.find(
      (event) => event.type === 'error',
    )
    expect(executorError).toMatchObject({
      code: 'ANTIGRAVITY_PROVIDER_ERROR',
      recoverable: true,
    })
    const executorMessage = (executorError as { message: string }).message
    expect(executorMessage).toContain('agent executor error')
    expect(executorMessage).not.toContain('stackFrame')
    expect(executorMessage).not.toContain('secret-json')
  })

  it('classifies every standalone provider error notice shape', () => {
    const notices = [
      '⚠ agent executor error: boom',
      '⚠ failed to construct executor: missing model',
      '⚠ INTERNAL (code 13): oops',
      '⚠ INTERNAL (code 13)',
      '⚠ UNAVAILABLE (code 14) try again',
      '⚠ There was a network issue connecting to the server, please try again.',
    ]
    for (const notice of notices) {
      expect(classifyAntigravityNotice(notice)).toMatchObject({
        code: 'ANTIGRAVITY_PROVIDER_ERROR',
        recoverable: true,
      })
    }
    expect(classifyAntigravityNotice('⚠ INTERNAL (code 13)x')).toBeNull()
    const withJson = classifyAntigravityNotice(
      '⚠ failed to construct executor: {"stack":"secret-value"}',
    )
    expect(withJson).toMatchObject({ code: 'ANTIGRAVITY_PROVIDER_ERROR' })
    expect(withJson?.message).not.toContain('secret-value')
    expect(withJson?.message).not.toContain('{')
    expect(
      classifyAntigravityNotice('⚠ MODEL_PLACEHOLDER_gemini_model'),
    ).toMatchObject({
      code: 'ANTIGRAVITY_MODEL_INVALID',
      recoverable: true,
    })
    expect(
      classifyAntigravityRpcError({
        message: 'MODEL_PLACEHOLDER_gemini_model',
      }),
    ).toMatchObject({
      code: 'ANTIGRAVITY_MODEL_INVALID',
      recoverable: true,
    })
  })

  it('does not misclassify normal multi-paragraph prose quoting a warning', async () => {
    const { events } = await collect('prose notice', { securityMode: 'auto' })
    await waitFor(() => events.some(settled))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'completed')).toMatchObject({
      rawText:
        '⚠ Individual quota reached\n\nThis is explanatory prose, not a provider notice.',
    })
  })
})
