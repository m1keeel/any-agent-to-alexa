import { readFileSync } from 'node:fs'

function readPackageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  const parsed = JSON.parse(raw) as { version?: unknown }
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('Package manifest is missing a valid version string')
  }
  return parsed.version
}

export const PACKAGE_VERSION = readPackageVersion()
