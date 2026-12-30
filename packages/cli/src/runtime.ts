export interface RuntimeInspection {
  ok: boolean
  runtime: 'node' | 'bun'
  nodeVersion: string
  bunVersion?: string
  standalone: boolean
  hasSqlite: boolean
  detail: string
}

export interface InspectRuntimeDeps {
  versions?: { node?: string | undefined; bun?: string | undefined } | undefined
  moduleUrl?: string | undefined
  loadSqlite?: (() => Promise<{ DatabaseSync?: unknown }>) | undefined
}

declare const __AATA_STANDALONE_BINARY__: boolean | undefined

const STANDALONE_BUN_URL_PATTERN =
  /(?:[/\\]|%5C)(?:\$bunfs|%24bunfs|~BUN|%7EBUN)(?:[/\\]|%5C)/i

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  hasPrerelease: boolean
}

export function isStandaloneBunBinary(
  versions?: { bun?: string },
  moduleUrl?: string,
): boolean {
  const bun = versions?.bun
  if (typeof bun !== 'string' || bun.length === 0) {
    return false
  }
  if (moduleUrl !== undefined) {
    return STANDALONE_BUN_URL_PATTERN.test(moduleUrl)
  }
  if (
    typeof __AATA_STANDALONE_BINARY__ === 'boolean' &&
    __AATA_STANDALONE_BINARY__
  ) {
    return true
  }
  return STANDALONE_BUN_URL_PATTERN.test(import.meta.url)
}

function parseVersion(version: string): ParsedVersion | undefined {
  const match = SEMVER_PATTERN.exec(version.trim())
  if (match === null) {
    return undefined
  }
  return {
    major: Number.parseInt(match[1] ?? '', 10),
    minor: Number.parseInt(match[2] ?? '', 10),
    patch: Number.parseInt(match[3] ?? '', 10),
    hasPrerelease: match[4] !== undefined,
  }
}

function versionAtLeast(
  version: string,
  minMajor: number,
  minMinor: number,
  minPatch: number,
): boolean {
  const parsed = parseVersion(version)
  if (parsed === undefined) {
    return false
  }
  if (parsed.major !== minMajor) {
    return parsed.major > minMajor
  }
  if (parsed.minor !== minMinor) {
    return parsed.minor > minMinor
  }
  if (parsed.patch !== minPatch) {
    return parsed.patch > minPatch
  }
  return !parsed.hasPrerelease
}

async function inspectSqlite(
  loadSqlite: () => Promise<{ DatabaseSync?: unknown }>,
): Promise<
  { hasSqlite: true; error?: undefined } | { hasSqlite: false; error: string }
> {
  try {
    const sqlite = await loadSqlite()
    if (typeof sqlite.DatabaseSync !== 'function') {
      return {
        hasSqlite: false,
        error: 'node:sqlite is available but DatabaseSync is missing',
      }
    }
    return { hasSqlite: true }
  } catch (error) {
    return {
      hasSqlite: false,
      error: `import("node:sqlite") failed: ${(error as Error).message}`,
    }
  }
}

export async function inspectRuntime(
  deps: InspectRuntimeDeps = {},
): Promise<RuntimeInspection> {
  const versions = deps.versions ?? process.versions
  const nodeVersion = versions.node ?? process.versions.node
  const bunVersion =
    typeof versions.bun === 'string' && versions.bun.length > 0
      ? versions.bun
      : undefined
  const standalone =
    bunVersion !== undefined &&
    isStandaloneBunBinary({ bun: bunVersion }, deps.moduleUrl)
  const loadSqlite = deps.loadSqlite ?? (() => import('node:sqlite'))
  const sqlite = await inspectSqlite(loadSqlite)

  if (bunVersion !== undefined) {
    if (!versionAtLeast(bunVersion, 1, 5, 0)) {
      return {
        ok: false,
        runtime: 'bun',
        nodeVersion,
        bunVersion,
        standalone,
        hasSqlite: sqlite.hasSqlite,
        detail: `Bun ${bunVersion} is below the required 1.5.0`,
      }
    }
    if (!sqlite.hasSqlite) {
      return {
        ok: false,
        runtime: 'bun',
        nodeVersion,
        bunVersion,
        standalone,
        hasSqlite: false,
        detail: sqlite.error,
      }
    }
    return {
      ok: true,
      runtime: 'bun',
      nodeVersion,
      bunVersion,
      standalone,
      hasSqlite: true,
      detail: standalone
        ? `Bun ${bunVersion} (standalone binary, Node compat ${nodeVersion}) with node:sqlite`
        : `Bun ${bunVersion} (Node compat ${nodeVersion}) with node:sqlite`,
    }
  }

  if (!versionAtLeast(nodeVersion, 22, 13, 0)) {
    return {
      ok: false,
      runtime: 'node',
      nodeVersion,
      standalone: false,
      hasSqlite: sqlite.hasSqlite,
      detail: `Node.js ${nodeVersion} is below the required 22.13.0`,
    }
  }
  if (!sqlite.hasSqlite) {
    return {
      ok: false,
      runtime: 'node',
      nodeVersion,
      standalone: false,
      hasSqlite: false,
      detail: sqlite.error,
    }
  }
  return {
    ok: true,
    runtime: 'node',
    nodeVersion,
    standalone: false,
    hasSqlite: true,
    detail: `Node.js ${nodeVersion} with node:sqlite`,
  }
}
