import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import {
  AcpDriver,
  HERMES_MINIMUM_VERSION,
  HermesDriver,
  compareHermesVersions,
  detectHermesVersion,
  isSupportedHermesVersion,
  parseHermesVersion,
  resolveHermesBinary,
} from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/hermes-mock.mjs', import.meta.url),
)
const dirs: string[] = []
const previousVersion = process.env['HERMES_MOCK_VERSION']

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  if (previousVersion === undefined) {
    delete process.env['HERMES_MOCK_VERSION']
  } else {
    process.env['HERMES_MOCK_VERSION'] = previousVersion
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-hermes-'))
  dirs.push(dir)
  return dir
}

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: 'hermes-run-1',
    prompt: 'hello hermes',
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
  throw new Error('Timed out waiting for Hermes event')
}

const settled = (event: NormalizedEvent): boolean =>
  event.type === 'completed' || event.type === 'error'

describe('Hermes version helpers', () => {
  it('parses and compares versions against the 0.23.0 floor', () => {
    expect(HERMES_MINIMUM_VERSION).toEqual({ major: 0, minor: 23, patch: 0 })
    expect(parseHermesVersion('hermes 0.24.1')).toEqual({
      major: 0,
      minor: 24,
      patch: 1,
    })
    expect(parseHermesVersion('not a version')).toBeNull()
    expect(
      compareHermesVersions(
        { major: 0, minor: 24, patch: 0 },
        HERMES_MINIMUM_VERSION,
      ),
    ).toBeGreaterThan(0)
    expect(
      compareHermesVersions(
        { major: 0, minor: 22, patch: 9 },
        HERMES_MINIMUM_VERSION,
      ),
    ).toBeLessThan(0)
    expect(isSupportedHermesVersion(HERMES_MINIMUM_VERSION)).toBe(true)
    expect(isSupportedHermesVersion({ major: 1, minor: 0, patch: 0 })).toBe(
      true,
    )
    expect(isSupportedHermesVersion({ major: 0, minor: 22, patch: 99 })).toBe(
      false,
    )
  })

  it('detects the version through `hermes acp --version`', async () => {
    const result = await detectHermesVersion(fixture)
    expect(result).toMatchObject({ ok: true, version: '0.24.1' })
  })

  it('rejects versions below the floor', async () => {
    process.env['HERMES_MOCK_VERSION'] = '0.22.0'
    const result = await detectHermesVersion(fixture)
    expect(result.ok).toBe(false)
    expect(result.code).toBe('HERMES_VERSION_UNSUPPORTED')
    expect(result.version).toBe('0.22.0')
  })

  it('forwards options.env to `hermes acp --version`', async () => {
    const missing = await detectHermesVersion(fixture, {
      env: { HERMES_REQUIRE_TOKEN: '1' },
    })
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain('HERMES_TEST_TOKEN')

    const present = await detectHermesVersion(fixture, {
      env: { HERMES_REQUIRE_TOKEN: '1', HERMES_TEST_TOKEN: 'available' },
    })
    expect(present).toMatchObject({ ok: true, version: '0.24.1' })
  })

  it('reports missing binaries', async () => {
    const result = await detectHermesVersion('/missing/hermes')
    expect(result.ok).toBe(false)
    expect(result.code).toBe('HERMES_BINARY_NOT_FOUND')
  })

  it('discovers ~/.local/bin/hermes and $HERMES_HOME/bin/hermes', () => {
    const home = tempDir()
    const localBin = join(home, '.local', 'bin')
    const hermesHomeBin = join(home, 'custom-hermes', 'bin')
    for (const dir of [localBin, hermesHomeBin]) {
      mkdirSync(dir, { recursive: true })
    }
    const localBinary = join(localBin, 'hermes')
    copyFileSync(fixture, localBinary)
    chmodSync(localBinary, 0o755)

    expect(resolveHermesBinary('hermes', {}, home)).toBe(localBinary)

    const customBinary = join(hermesHomeBin, 'hermes')
    copyFileSync(fixture, customBinary)
    chmodSync(customBinary, 0o755)
    const emptyPathHome = tempDir()
    expect(
      resolveHermesBinary(
        'hermes',
        { HERMES_HOME: join(home, 'custom-hermes') },
        emptyPathHome,
      ),
    ).toBe(customBinary)

    expect(
      resolveHermesBinary('definitely-missing-hermes', {}, tempDir()),
    ).toBe('definitely-missing-hermes')
  })
})

describe('HermesDriver ACP transport', () => {
  it('normalizes `<tool>: <preview>` tool titles and completes', async () => {
    const driver = new HermesDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ securityMode: 'auto' }),
      { hermesBinary: fixture, transport: 'acp', acpInitTimeoutMs: 3000 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))

    expect(events.find((event) => event.type === 'progress')).toEqual({
      type: 'progress',
      toolName: 'terminal',
      summary: 'terminal: pytest -q',
      target: 'pytest',
      targetKind: 'command',
    })
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Hermes answer',
    })
  })

  it('fails closed on execute tool calls in read-only mode', async () => {
    const driver = new HermesDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input(),
      { hermesBinary: fixture, transport: 'acp', acpInitTimeoutMs: 3000 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))

    expect(
      events.find((event) => event.type === 'needs_approval'),
    ).toMatchObject({
      type: 'needs_approval',
      approvalId: 't1',
      summary: 'terminal: pytest -q',
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.some((event) => event.type === 'completed')).toBe(false)
  })

  it('maps the unconfigured-provider notice to HERMES_NO_PROVIDER', async () => {
    const driver = new HermesDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ prompt: 'noprovider', securityMode: 'auto' }),
      { hermesBinary: fixture, transport: 'acp', acpInitTimeoutMs: 3000 },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'HERMES_NO_PROVIDER',
      recoverable: true,
    })
  })

  it('forwards keepAliveMs to the ACP driver', async () => {
    const spy = vi
      .spyOn(AcpDriver.prototype, 'startRun')
      .mockResolvedValue({ cancel: async () => undefined })
    try {
      const driver = new HermesDriver()
      await driver.startRun(
        input({ securityMode: 'auto' }),
        {
          hermesBinary: fixture,
          transport: 'acp',
          acpInitTimeoutMs: 3000,
          keepAliveMs: 4321,
        },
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
    process.env['HERMES_MOCK_VERSION'] = '0.20.0'
    const driver = new HermesDriver()
    await expect(
      driver.startRun(
        input(),
        { hermesBinary: fixture, transport: 'acp' },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'HERMES_VERSION_UNSUPPORTED' })
  })

  it('passes config.env to version detection and the ACP run', async () => {
    const driver = new HermesDriver()
    const denied = await driver.inspect({
      hermesBinary: fixture,
      transport: 'acp',
      env: { HERMES_REQUIRE_TOKEN: '1' },
    })
    expect(denied.ok).toBe(false)

    const inspected = await driver.inspect({
      hermesBinary: fixture,
      transport: 'acp',
      env: { HERMES_REQUIRE_TOKEN: '1', HERMES_TEST_TOKEN: 'available' },
    })
    expect(inspected).toMatchObject({ ok: true, version: '0.24.1' })

    const health = await driver.healthcheck({
      hermesBinary: fixture,
      transport: 'acp',
      acpInitTimeoutMs: 3000,
      env: { HERMES_REQUIRE_TOKEN: '1', HERMES_TEST_TOKEN: 'available' },
    })
    expect(health.ok).toBe(true)

    const events: NormalizedEvent[] = []
    await driver.startRun(
      input({ securityMode: 'auto' }),
      {
        hermesBinary: fixture,
        transport: 'acp',
        acpInitTimeoutMs: 3000,
        env: { HERMES_REQUIRE_TOKEN: '1', HERMES_TEST_TOKEN: 'available' },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Hermes answer',
    })
  })

  it('healthchecks the binary, version and bounded ACP handshake', async () => {
    const driver = new HermesDriver()
    const result = await driver.healthcheck({
      hermesBinary: fixture,
      transport: 'acp',
      acpInitTimeoutMs: 3000,
    })
    expect(result.ok).toBe(true)
    expect(result.detail).toContain('binary=')
    expect(result.detail).toContain('version=0.24.1')
    expect(result.detail).toContain('transport=acp')
  })
})

describe('HermesDriver HTTP transport', () => {
  it('delegates startRun to the universal HTTP driver', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: 'Remote Hermes answer' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const driver = new HermesDriver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input(),
      {
        transport: 'http',
        http: { baseUrl: 'https://hermes.example', mode: 'webhook' },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some(settled))
    expect(events.find((event) => event.type === 'completed')).toEqual({
      type: 'completed',
      rawText: 'Remote Hermes answer',
    })
  })

  it('delegates healthcheck to the HTTP driver', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const driver = new HermesDriver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const result = await driver.healthcheck({
      transport: 'http',
      http: { baseUrl: 'https://hermes.example' },
    })
    expect(result).toEqual({ ok: true, detail: 'GET /health -> 200' })
  })
})
