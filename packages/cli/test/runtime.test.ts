import { describe, expect, it } from 'vitest'
import {
  inspectRuntime,
  isStandaloneBunBinary,
  type InspectRuntimeDeps,
} from '../src/runtime.js'

const sqliteAvailable = async (): Promise<{ DatabaseSync: unknown }> => ({
  DatabaseSync: function DatabaseSync(): void {
    // Test double: only the constructor type is inspected.
  },
})

function deps(overrides: Partial<InspectRuntimeDeps>): InspectRuntimeDeps {
  return {
    loadSqlite: sqliteAvailable,
    ...overrides,
  }
}

describe('isStandaloneBunBinary', () => {
  it('detects Bun virtual filesystem URLs only when a Bun version is present', () => {
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///$bunfs/root/packages/cli/src/index.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///B:/~BUN/root/packages/cli/src/index.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///B:/%7EBUN/root/packages/cli/src/index.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///B:%5C~BUN%5Croot%5Cpackages%5Ccli%5Csrc%5Cindex.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'B:\\~BUN\\root\\packages\\cli\\src\\index.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///%24bunfs/root/packages/cli/src/index.ts',
      ),
    ).toBe(true)
    expect(
      isStandaloneBunBinary(
        { bun: '1.5.0' },
        'file:///repo/packages/cli/src/runtime.ts',
      ),
    ).toBe(false)
    expect(
      isStandaloneBunBinary(
        { bun: '' },
        'file:///$bunfs/root/packages/cli/src/index.ts',
      ),
    ).toBe(false)
    expect(
      isStandaloneBunBinary(
        { node: '22.13.0' } as unknown as { bun?: string },
        'file:///$bunfs/root/packages/cli/src/index.ts',
      ),
    ).toBe(false)
    expect(isStandaloneBunBinary({}, 'file:///$bunfs/root/aata')).toBe(false)
  })
})

describe('inspectRuntime', () => {
  it('reports Node >= 22.13 with sqlite using the legacy detail string', async () => {
    const runtime = await inspectRuntime(
      deps({ versions: { node: '22.13.0' } }),
    )
    expect(runtime).toEqual({
      ok: true,
      runtime: 'node',
      nodeVersion: '22.13.0',
      standalone: false,
      hasSqlite: true,
      detail: 'Node.js 22.13.0 with node:sqlite',
    })
    expect(runtime).not.toHaveProperty('bunVersion')
  })

  it('fails closed for Node below 22.13', async () => {
    const runtime = await inspectRuntime(
      deps({ versions: { node: '20.19.4' } }),
    )
    expect(runtime.ok).toBe(false)
    expect(runtime.runtime).toBe('node')
    expect(runtime.detail).toBe('Node.js 20.19.4 is below the required 22.13.0')
  })

  it('reports Bun >= 1.5.0 non-standalone with node:sqlite', async () => {
    const runtime = await inspectRuntime(
      deps({
        versions: { bun: '1.5.0', node: '22.13.0' },
        moduleUrl: 'file:///repo/packages/cli/src/runtime.ts',
      }),
    )
    expect(runtime).toEqual({
      ok: true,
      runtime: 'bun',
      nodeVersion: '22.13.0',
      bunVersion: '1.5.0',
      standalone: false,
      hasSqlite: true,
      detail: 'Bun 1.5.0 (Node compat 22.13.0) with node:sqlite',
    })
  })

  it('detects Bun standalone binaries on POSIX and Windows URLs', async () => {
    const posix = await inspectRuntime(
      deps({
        versions: { bun: '1.5.0', node: '22.13.0' },
        moduleUrl: 'file:///$bunfs/root/packages/cli/src/runtime.ts',
      }),
    )
    expect(posix.ok).toBe(true)
    expect(posix.runtime).toBe('bun')
    expect(posix.standalone).toBe(true)
    expect(posix.detail).toBe(
      'Bun 1.5.0 (standalone binary, Node compat 22.13.0) with node:sqlite',
    )
    expect(posix.detail).toContain('standalone binary')

    const windows = await inspectRuntime(
      deps({
        versions: { bun: '1.5.0', node: '22.13.0' },
        moduleUrl: 'file:///B:/~BUN/root/packages/cli/src/runtime.ts',
      }),
    )
    expect(windows.ok).toBe(true)
    expect(windows.runtime).toBe('bun')
    expect(windows.standalone).toBe(true)
    expect(windows.detail).toContain('standalone binary')
  })

  it('fails closed for Bun below 1.5.0', async () => {
    const runtime = await inspectRuntime(
      deps({ versions: { bun: '1.4.9', node: '22.13.0' } }),
    )
    expect(runtime.ok).toBe(false)
    expect(runtime.runtime).toBe('bun')
    expect(runtime.bunVersion).toBe('1.4.9')
    expect(runtime.detail).toBe('Bun 1.4.9 is below the required 1.5.0')
  })

  it('rejects prerelease and malformed versions below the minimum gates', async () => {
    const nodeNightly = await inspectRuntime(
      deps({ versions: { node: '22.13.0-nightly' } }),
    )
    expect(nodeNightly.ok).toBe(false)
    expect(nodeNightly.detail).toBe(
      'Node.js 22.13.0-nightly is below the required 22.13.0',
    )

    const bunCanary = await inspectRuntime(
      deps({ versions: { bun: '1.5.0-canary.1', node: '22.13.0' } }),
    )
    expect(bunCanary.ok).toBe(false)
    expect(bunCanary.detail).toBe(
      'Bun 1.5.0-canary.1 is below the required 1.5.0',
    )

    for (const malformed of ['22.13foo', '22.13', '22.13.0.1']) {
      const runtime = await inspectRuntime(
        deps({ versions: { node: malformed } }),
      )
      expect(runtime.ok, malformed).toBe(false)
    }
    for (const malformed of ['1.5foo', '1.5', '1.5.0.1']) {
      const runtime = await inspectRuntime(
        deps({ versions: { bun: malformed, node: '22.13.0' } }),
      )
      expect(runtime.ok, malformed).toBe(false)
    }
  })

  it('accepts prerelease versions whose core version is above the minimum', async () => {
    const nodeNext = await inspectRuntime(
      deps({ versions: { node: '22.14.0-nightly' } }),
    )
    expect(nodeNext.ok).toBe(true)

    const bunNext = await inspectRuntime(
      deps({ versions: { bun: '1.6.0-canary.1', node: '22.13.0' } }),
    )
    expect(bunNext.ok).toBe(true)
    expect(bunNext.detail).toBe(
      'Bun 1.6.0-canary.1 (Node compat 22.13.0) with node:sqlite',
    )
  })

  it('accepts explicit undefined optional dependency fields', async () => {
    const runtime = await inspectRuntime({
      versions: { node: '22.13.0', bun: undefined },
      moduleUrl: undefined,
      loadSqlite: sqliteAvailable,
    })
    expect(runtime.ok).toBe(true)
    expect(runtime.runtime).toBe('node')
  })

  it('fails closed when node:sqlite throws under Node and Bun', async () => {
    const nodeRuntime = await inspectRuntime(
      deps({
        versions: { node: '22.13.0' },
        loadSqlite: async () => {
          throw new Error('sqlite disabled')
        },
      }),
    )
    expect(nodeRuntime.ok).toBe(false)
    expect(nodeRuntime.hasSqlite).toBe(false)
    expect(nodeRuntime.detail).toBe(
      'import("node:sqlite") failed: sqlite disabled',
    )

    const bunRuntime = await inspectRuntime(
      deps({
        versions: { bun: '1.5.0', node: '22.13.0' },
        loadSqlite: async () => {
          throw new Error('sqlite disabled')
        },
      }),
    )
    expect(bunRuntime.ok).toBe(false)
    expect(bunRuntime.hasSqlite).toBe(false)
    expect(bunRuntime.detail).toBe(
      'import("node:sqlite") failed: sqlite disabled',
    )
  })

  it('fails closed when DatabaseSync is missing under Node and Bun', async () => {
    const nodeRuntime = await inspectRuntime(
      deps({
        versions: { node: '22.13.0' },
        loadSqlite: async () => ({}),
      }),
    )
    expect(nodeRuntime.ok).toBe(false)
    expect(nodeRuntime.hasSqlite).toBe(false)
    expect(nodeRuntime.detail).toBe(
      'node:sqlite is available but DatabaseSync is missing',
    )

    const bunRuntime = await inspectRuntime(
      deps({
        versions: { bun: '1.5.0', node: '22.13.0' },
        loadSqlite: async () => ({}),
      }),
    )
    expect(bunRuntime.ok).toBe(false)
    expect(bunRuntime.hasSqlite).toBe(false)
    expect(bunRuntime.detail).toBe(
      'node:sqlite is available but DatabaseSync is missing',
    )
  })

  it('inspects the real Node.js runtime and node:sqlite when no deps are provided', async () => {
    const runtime = await inspectRuntime()
    expect(runtime.runtime).toBe('node')
    expect(runtime.nodeVersion).toBe(process.versions.node)
    expect(runtime.ok).toBe(true)
    expect(runtime.hasSqlite).toBe(true)
    expect(runtime.standalone).toBe(false)
    expect(runtime.detail).toBe(
      `Node.js ${process.versions.node} with node:sqlite`,
    )
  })
})
