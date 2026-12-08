import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const root = new URL('../../../', import.meta.url)

function packageJson(relative: string): Record<string, unknown> {
  const suffix = relative === '' ? 'package.json' : `${relative}/package.json`
  return JSON.parse(readFileSync(new URL(suffix, root), 'utf8')) as Record<
    string,
    unknown
  >
}

describe('publish metadata', () => {
  it('keeps the root private and publishes the runtime packages publicly', () => {
    expect(packageJson('')).toMatchObject({ private: true })
    for (const relative of [
      'packages/core',
      'packages/drivers',
      'packages/alexa-skill',
      'packages/bridge-server',
      'packages/cli',
    ]) {
      expect(packageJson(relative).publishConfig, relative).toEqual({
        access: 'public',
      })
    }
  })

  it('exposes the aata-agents package with both bins', () => {
    const cli = packageJson('packages/cli')
    expect(cli.name).toBe('aata-agents')
    expect(cli.bin).toEqual({
      aata: './dist/index.js',
      'aata-agents': './dist/index.js',
    })
    expect(cli.bin).not.toHaveProperty('any-agent-alexa')
  })

  it('keeps alexa-skill templates in the publish file list', () => {
    expect(packageJson('packages/alexa-skill').files).toEqual([
      'dist',
      'skill-package',
    ])
  })

  it('keeps the duplicated alexacli test fixture byte-identical', () => {
    const cliFixture = readFileSync(
      new URL('./fixtures/alexacli-mock.mjs', import.meta.url),
      'utf8',
    )
    const coreFixture = readFileSync(
      new URL('../../core/test/fixtures/alexacli-mock.mjs', import.meta.url),
      'utf8',
    )
    expect(cliFixture).toBe(coreFixture)
  })
})
