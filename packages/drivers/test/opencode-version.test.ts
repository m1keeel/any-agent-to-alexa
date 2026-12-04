import { describe, expect, it } from 'vitest'
import {
  compareVersions,
  detectOpenCodeVersion,
  isSupportedOpenCodeVersion,
  parseOpenCodeVersion,
  selectOpenCodeTransport,
  type OpenCodeSelectionResult,
  type VersionDetectionResult,
} from '../src/index.js'

function detected(version: string): VersionDetectionResult {
  const parsed = parseOpenCodeVersion(version)
  if (parsed === null) {
    throw new Error(`test version ${version} is invalid`)
  }
  return { ok: true, version, major: parsed.major, parsed }
}

function detectWith(version: string): () => Promise<VersionDetectionResult> {
  return async () => detected(version)
}

async function select(
  version: string,
  preference: 'auto' | '1' | '2' = 'auto',
  transport: 'auto' | 'http' | 'acp' = 'auto',
  binary = 'opencode',
): Promise<OpenCodeSelectionResult> {
  return await selectOpenCodeTransport({
    binary,
    version: preference,
    transport,
    detect: detectWith(version),
  })
}

describe('parseOpenCodeVersion', () => {
  it('parses plain, v-prefixed and prerelease semver', () => {
    expect(parseOpenCodeVersion('2.4.2')?.raw).toBe('2.4.2')
    expect(parseOpenCodeVersion('opencode v1.18.31\n')?.raw).toBe('1.18.31')
    expect(parseOpenCodeVersion('2.0.14-beta.1')?.prerelease).toBe('beta.1')
    expect(parseOpenCodeVersion('not a version')).toBeNull()
  })

  it('compares prereleases below the corresponding release', () => {
    const prerelease = parseOpenCodeVersion('2.0.14-beta.1')!
    const release = parseOpenCodeVersion('2.0.14')!
    expect(compareVersions(prerelease, release)).toBeLessThan(0)
    expect(isSupportedOpenCodeVersion(prerelease)).toBe(false)
    expect(isSupportedOpenCodeVersion(release)).toBe(true)
  })
})

describe('detectOpenCodeVersion', () => {
  it('uses an injectable runner and never a shell', async () => {
    const calls: Array<{ binary: string; args: string[]; timeoutMs: number }> =
      []
    const result = await detectOpenCodeVersion('opencode2', {
      runner: async (binary, args, options) => {
        calls.push({ binary, args, timeoutMs: options.timeoutMs })
        return { stdout: 'v2.0.14\n', stderr: '', exitCode: 0 }
      },
    })
    expect(result).toMatchObject({ ok: true, version: '2.0.14', major: 2 })
    expect(calls).toEqual([
      { binary: 'opencode2', args: ['--version'], timeoutMs: 3000 },
    ])
  })

  it('reports missing binaries and unknown output', async () => {
    const missing = await detectOpenCodeVersion('missing-opencode', {
      runner: async () => ({
        stdout: '',
        stderr: '',
        exitCode: null,
        errorMessage: 'spawn missing-opencode ENOENT',
      }),
    })
    expect(missing).toMatchObject({
      ok: false,
      code: 'OPENCODE_BINARY_NOT_FOUND',
    })

    const unknown = await detectOpenCodeVersion('opencode', {
      runner: async () => ({ stdout: 'hello', stderr: '', exitCode: 0 }),
    })
    expect(unknown).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNKNOWN',
    })
  })

  it('reports non-zero exits with stderr detail', async () => {
    const result = await detectOpenCodeVersion('opencode', {
      runner: async () => ({ stdout: '', stderr: 'boom', exitCode: 3 }),
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNKNOWN',
    })
    if (!result.ok) {
      expect(result.reason).toContain('boom')
    }
  })
})

describe('OpenCode transport selection', () => {
  it('selects HTTP+SSE for 1.x and ACP for 2.x on auto', async () => {
    expect(await select('1.18.31')).toMatchObject({
      ok: true,
      transport: 'http',
      major: 1,
    })
    expect(await select('2.0.14')).toMatchObject({
      ok: true,
      transport: 'acp',
      major: 2,
    })
    expect(await select('2.4.2')).toMatchObject({ ok: true, transport: 'acp' })
  })

  it('honors explicit transport=acp on 1.x and rejects HTTP on 2.x', async () => {
    expect(await select('1.18.31', 'auto', 'acp')).toMatchObject({
      ok: true,
      transport: 'acp',
    })
    expect(await select('2.0.14', 'auto', 'http')).toMatchObject({
      ok: false,
      code: 'OPENCODE_TRANSPORT_MISMATCH',
    })
    expect(await select('2.4.2', '2', 'http')).toMatchObject({
      ok: false,
      code: 'OPENCODE_TRANSPORT_MISMATCH',
    })
  })

  it('rejects explicit version preferences that do not match the binary', async () => {
    expect(await select('2.0.14', '1')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_MISMATCH',
    })
    expect(await select('1.18.31', '2')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_MISMATCH',
    })
  })

  it('rejects below-floor, prerelease, unknown-major and missing versions', async () => {
    expect(await select('1.18.30')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
    })
    expect(await select('2.0.13')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
    })
    expect(await select('2.0.14-beta.1')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
    })
    expect(await select('3.0.0')).toMatchObject({
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
    })

    const missing = await selectOpenCodeTransport({
      binary: 'missing-opencode',
      version: 'auto',
      transport: 'auto',
      detect: async () => ({
        ok: false,
        code: 'OPENCODE_BINARY_NOT_FOUND',
        reason: 'not found',
      }),
    })
    expect(missing).toMatchObject({
      ok: false,
      code: 'OPENCODE_BINARY_NOT_FOUND',
    })
  })

  it('keeps the opencode2 alias and exposes a reusable decision object', async () => {
    const result = await select('2.0.14', 'auto', 'auto', 'opencode2')
    expect(result).toEqual({
      ok: true,
      binary: 'opencode2',
      version: '2.0.14',
      major: 2,
      transport: 'acp',
      reason: expect.stringContaining('ACP'),
    })
  })
})
