import type * as NodeChildProcess from 'node:child_process'
import { vi } from 'vitest'

/**
 * Windows cannot execute a `.mjs` fixture directly even when it has a shebang.
 * The driver test fixtures are Node scripts, so route those spawn calls through
 * the current Node executable on Windows. Production code is unaffected.
 */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>()
  if (process.platform !== 'win32') {
    return actual
  }
  const originalSpawn = actual.spawn
  const spawn = ((...args: Parameters<typeof originalSpawn>) => {
    const [command, commandArgs, options] = args
    if (typeof command === 'string' && command.endsWith('.mjs')) {
      const quoted = Array.isArray(commandArgs) ? commandArgs : []
      return originalSpawn(
        process.execPath,
        [command, ...quoted] as string[],
        options as never,
      )
    }
    return originalSpawn(...args)
  }) as typeof originalSpawn
  return { ...actual, spawn }
})
