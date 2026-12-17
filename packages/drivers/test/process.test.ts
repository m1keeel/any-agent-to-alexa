import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isExecutableAvailable } from '../src/index.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-process-'))
  dirs.push(dir)
  return dir
}

describe('isExecutableAvailable', () => {
  it('preserves POSIX executable checks', () => {
    const dir = tempDir()
    const executable = join(dir, 'tool')
    writeFileSync(executable, '#!/bin/sh\n')
    chmodSync(executable, 0o755)
    expect(isExecutableAvailable('tool', { PATH: dir }, 'linux')).toBe(true)

    const nonExecutable = join(dir, 'not-executable')
    writeFileSync(nonExecutable, '#!/bin/sh\n')
    chmodSync(nonExecutable, 0o644)
    expect(
      isExecutableAvailable('not-executable', { PATH: dir }, 'linux'),
    ).toBe(false)
    expect(isExecutableAvailable(nonExecutable, { PATH: dir }, 'linux')).toBe(
      false,
    )
  })

  it('resolves Windows PATH binaries through default PATHEXT extensions', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'agy.exe'), 'fake')
    expect(isExecutableAvailable('agy', { PATH: dir }, 'win32')).toBe(true)
    expect(isExecutableAvailable('missing', { PATH: dir }, 'win32')).toBe(false)
  })

  it('honors Windows PATHEXT with case-insensitive env and extensions', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'tool.cmd'), 'fake')
    writeFileSync(join(dir, 'other.exe'), 'fake')
    expect(
      isExecutableAvailable('tool', { Path: dir, Pathext: '.Cmd' }, 'win32'),
    ).toBe(true)
    expect(
      isExecutableAvailable('other', { Path: dir, Pathext: '.CMD' }, 'win32'),
    ).toBe(false)
    expect(
      isExecutableAvailable(
        'other',
        { PATH: dir, PATHEXT: '.EXE;.CMD' },
        'win32',
      ),
    ).toBe(true)
    expect(
      isExecutableAvailable('other', { PATH: dir, PATHEXT: 'EXE' }, 'win32'),
    ).toBe(true)
  })

  it('splits Windows PATH on semicolons and keeps explicit paths exact', () => {
    const first = tempDir()
    const second = tempDir()
    writeFileSync(join(second, 'agy.exe'), 'fake')
    expect(
      isExecutableAvailable('agy', { PATH: `${first};${second}` }, 'win32'),
    ).toBe(true)
    expect(
      isExecutableAvailable(join(second, 'agy'), { PATH: second }, 'win32'),
    ).toBe(false)
    expect(
      isExecutableAvailable(join(second, 'agy.exe'), { PATH: '' }, 'win32'),
    ).toBe(true)
  })
})
