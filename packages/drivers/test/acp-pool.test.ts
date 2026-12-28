import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { NormalizedEvent, RunInput } from '@any-agent-alexa/core'
import { AcpDriver, AcpProcessPool } from '../src/index.js'

const fixture = fileURLToPath(
  new URL('./fixtures/acp-pool-mock.mjs', import.meta.url),
)

interface LogEntry {
  event: string
  pid?: number
  sessionId?: string
  text?: string
}

function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) {
    return []
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LogEntry)
}

function input(prompt: string, overrides: Partial<RunInput> = {}): RunInput {
  return {
    runId: `run-${prompt}`,
    prompt,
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
  throw new Error('Timed out waiting for condition')
}

async function runTurn(
  driver: AcpDriver,
  prompt: string,
  config: Record<string, unknown>,
  overrides: Partial<RunInput> = {},
): Promise<{ events: NormalizedEvent[]; sessionId?: string }> {
  const events: NormalizedEvent[] = []
  await driver.startRun(
    input(prompt, overrides),
    { command: fixture, initTimeoutMs: 3000, ...config },
    (event) => events.push(event),
  )
  await waitFor(() =>
    events.some(
      (event) => event.type === 'completed' || event.type === 'error',
    ),
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  const session = events.find((event) => event.type === 'session_bound')
  return {
    events,
    ...(session?.type === 'session_bound'
      ? { sessionId: session.externalSessionId }
      : {}),
  }
}

const drivers: AcpDriver[] = []
const tempDirs: string[] = []

function makeDriver(options: { maxIdleProcesses?: number } = {}): AcpDriver {
  const driver = new AcpDriver(options)
  drivers.push(driver)
  return driver
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aaa-acp-pool-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    await driver.shutdown()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AcpDriver keep-alive pool', () => {
  it('reuses a warm process for the same session and config', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath } }
    const first = await runTurn(driver, 'first', config)
    expect(first.sessionId).toBeDefined()
    const second = await runTurn(driver, 'second', config, {
      ...(first.sessionId !== undefined
        ? { externalSessionId: first.sessionId }
        : {}),
    })
    expect(second.events).toContainEqual({
      type: 'completed',
      rawText: 'pong second',
    })
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(1)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(1)
    expect(
      log.filter((entry) => entry.event === 'session/prompt'),
    ).toHaveLength(2)
  })

  it('never reuses a process across securityMode or cwd changes', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const cwdA = tempDir()
    const cwdB = tempDir()
    const driver = makeDriver()
    const env = { ACP_POOL_LOG: logPath }
    const first = await runTurn(
      driver,
      'first',
      { keepAliveMs: 5000, env },
      {
        cwd: cwdA,
        securityMode: 'read-only',
      },
    )
    await runTurn(
      driver,
      'second',
      { keepAliveMs: 5000, env },
      {
        ...(first.sessionId !== undefined
          ? { externalSessionId: first.sessionId }
          : {}),
        cwd: cwdA,
        securityMode: 'auto',
      },
    )
    await runTurn(
      driver,
      'third',
      { keepAliveMs: 5000, env },
      {
        ...(first.sessionId !== undefined
          ? { externalSessionId: first.sessionId }
          : {}),
        cwd: cwdB,
        securityMode: 'read-only',
      },
    )
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(3)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(3)
  })

  it('never reuses a process across deferReadOnlyExecuteStub changes', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const env = { ACP_POOL_LOG: logPath }
    const first = await runTurn(
      driver,
      'first',
      { keepAliveMs: 5000, env, deferReadOnlyExecuteStub: false },
      { securityMode: 'read-only' },
    )
    await runTurn(
      driver,
      'second',
      { keepAliveMs: 5000, env, deferReadOnlyExecuteStub: true },
      {
        ...(first.sessionId !== undefined
          ? { externalSessionId: first.sessionId }
          : {}),
        securityMode: 'read-only',
      },
    )
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(2)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(2)
  })

  it('fails closed and does not release an unresolved execute stub to the pool', async () => {
    const dir = tempDir()
    const workspace = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = {
      keepAliveMs: 5000,
      deferReadOnlyExecuteStub: true,
      env: { ACP_POOL_LOG: logPath },
    }
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('unresolved stub', { cwd: workspace }),
      { command: fixture, initTimeoutMs: 3000, ...config },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: 'call-unresolved',
      summary: 'shell',
    })
    expect(events.some((event) => event.type === 'completed')).toBe(false)
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(JSON.stringify(events)).not.toContain(workspace)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const bound = events.find((event) => event.type === 'session_bound')
    const sessionId =
      bound?.type === 'session_bound' ? bound.externalSessionId : undefined
    expect(sessionId).toBeDefined()
    const second = await runTurn(driver, 'second', config, {
      cwd: workspace,
      ...(sessionId !== undefined ? { externalSessionId: sessionId } : {}),
    })
    expect(second.events).toContainEqual({
      type: 'completed',
      rawText: 'pong second',
    })
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(2)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(2)
  })

  it('fails closed and does not release a reused pending execute toolCallId to the pool', async () => {
    const dir = tempDir()
    const workspace = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = {
      keepAliveMs: 5000,
      deferReadOnlyExecuteStub: true,
      env: { ACP_POOL_LOG: logPath },
    }
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('reuse pending stub', { cwd: workspace }),
      { command: fixture, initTimeoutMs: 3000, ...config },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    expect(events.find((event) => event.type === 'needs_approval')).toEqual({
      type: 'needs_approval',
      approvalId: 'call-pending',
      summary: 'shell',
    })
    expect(events.some((event) => event.type === 'completed')).toBe(false)
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(JSON.stringify(events)).not.toContain(workspace)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const bound = events.find((event) => event.type === 'session_bound')
    const sessionId =
      bound?.type === 'session_bound' ? bound.externalSessionId : undefined
    expect(sessionId).toBeDefined()
    const second = await runTurn(driver, 'second', config, {
      cwd: workspace,
      ...(sessionId !== undefined ? { externalSessionId: sessionId } : {}),
    })
    expect(second.events).toContainEqual({
      type: 'completed',
      rawText: 'pong second',
    })
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(2)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(2)
  })

  it('fails closed for a title-only execute command stub at turn end', async () => {
    const workspace = tempDir()
    const driver = makeDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('title unresolved stub', { cwd: workspace }),
      {
        command: fixture,
        initTimeoutMs: 3000,
        keepAliveMs: 5000,
        deferReadOnlyExecuteStub: true,
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'needs_approval'))
    const approval = events.find(
      (event): event is Extract<NormalizedEvent, { type: 'needs_approval' }> =>
        event.type === 'needs_approval',
    )
    expect(approval).toMatchObject({
      type: 'needs_approval',
      approvalId: 'call-title-unresolved',
    })
    expect(approval?.summary).not.toContain(workspace)
    expect(events.some((event) => event.type === 'completed')).toBe(false)
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('disables pooling when keepAliveMs is 0', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 0, env: { ACP_POOL_LOG: logPath } }
    const first = await runTurn(driver, 'first', config)
    await runTurn(driver, 'second', config, {
      ...(first.sessionId !== undefined
        ? { externalSessionId: first.sessionId }
        : {}),
    })
    const log = readLog(logPath)
    expect(log.filter((entry) => entry.event === 'spawn')).toHaveLength(2)
    expect(log.filter((entry) => entry.event === 'initialize')).toHaveLength(2)
  })

  it('terminates idle children on TTL expiry, disposeSession and shutdown', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 80, env: { ACP_POOL_LOG: logPath } }
    const first = await runTurn(driver, 'first', config)
    const childPid = readLog(logPath).find(
      (entry) => entry.event === 'spawn',
    )?.pid
    expect(childPid).toBeDefined()
    await waitFor(() => {
      try {
        process.kill(childPid as number, 0)
        return false
      } catch {
        return true
      }
    })
    // After expiry a new turn must spawn a new process.
    await runTurn(driver, 'second', config, {
      ...(first.sessionId !== undefined
        ? { externalSessionId: first.sessionId }
        : {}),
    })
    expect(
      readLog(logPath).filter((entry) => entry.event === 'spawn'),
    ).toHaveLength(2)

    const driver2 = makeDriver()
    const logPath2 = join(dir, 'acp2.log')
    const config2 = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath2 } }
    const run = await runTurn(driver2, 'third', config2)
    const secondPid = readLog(logPath2).find(
      (entry) => entry.event === 'spawn',
    )?.pid
    await driver2.disposeSession(run.sessionId ?? '')
    await waitFor(() => {
      try {
        process.kill(secondPid as number, 0)
        return false
      } catch {
        return true
      }
    })
  })

  it('terminates children on cancel, protocol error and shutdown', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath } }
    const events: NormalizedEvent[] = []
    const handle = await driver.startRun(
      input('hang'),
      { command: fixture, initTimeoutMs: 3000, ...config },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'session_bound'))
    const hangPid = readLog(logPath).find(
      (entry) => entry.event === 'spawn',
    )?.pid
    await handle.cancel()
    await waitFor(() => {
      try {
        process.kill(hangPid as number, 0)
        return false
      } catch {
        return true
      }
    })

    const logPath2 = join(dir, 'acp2.log')
    const errorDriver = makeDriver()
    const errorEvents: NormalizedEvent[] = []
    await errorDriver.startRun(
      input('error'),
      {
        command: fixture,
        initTimeoutMs: 3000,
        keepAliveMs: 5000,
        env: { ACP_POOL_LOG: logPath2 },
      },
      (event) => errorEvents.push(event),
    )
    await waitFor(() => errorEvents.some((event) => event.type === 'error'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const errorPid = readLog(logPath2).find(
      (entry) => entry.event === 'spawn',
    )?.pid
    await waitFor(() => {
      try {
        process.kill(errorPid as number, 0)
        return false
      } catch {
        return true
      }
    })
  })

  it('does not re-pool a turn disposed while it is in flight', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath } }
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('slow'),
      { command: fixture, initTimeoutMs: 3000, ...config },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'session_bound'))
    const bound = events.find((event) => event.type === 'session_bound')
    const sessionId =
      bound?.type === 'session_bound' ? bound.externalSessionId : ''
    const firstPid = readLog(logPath).find(
      (entry) => entry.event === 'spawn',
    )?.pid
    expect(sessionId).not.toBe('')
    expect(firstPid).toBeDefined()

    await driver.disposeSession(sessionId)
    await waitFor(() =>
      events.some(
        (event) => event.type === 'completed' || event.type === 'error',
      ),
    )
    await waitFor(() => {
      try {
        process.kill(firstPid as number, 0)
        return false
      } catch {
        return true
      }
    })

    // A later turn for the same session spawns a fresh process instead of
    // receiving a process that completed after disposal.
    await runTurn(driver, 'again', config, { externalSessionId: sessionId })
    const spawns = readLog(logPath).filter((entry) => entry.event === 'spawn')
    expect(spawns).toHaveLength(2)
    expect(
      readLog(logPath).filter((entry) => entry.event === 'initialize'),
    ).toHaveLength(2)
  })

  it('does not re-pool a turn that completes after shutdown', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const events: NormalizedEvent[] = []
    await driver.startRun(
      input('slow'),
      {
        command: fixture,
        initTimeoutMs: 3000,
        keepAliveMs: 5000,
        env: { ACP_POOL_LOG: logPath },
      },
      (event) => events.push(event),
    )
    await waitFor(() => events.some((event) => event.type === 'session_bound'))
    const pid = readLog(logPath).find((entry) => entry.event === 'spawn')?.pid
    expect(pid).toBeDefined()
    await driver.shutdown()
    await waitFor(() =>
      events.some(
        (event) => event.type === 'completed' || event.type === 'error',
      ),
    )
    await waitFor(() => {
      try {
        process.kill(pid as number, 0)
        return false
      } catch {
        return true
      }
    })
  })

  it('terminates warm idle children on explicit shutdown', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver()
    const config = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath } }
    await runTurn(driver, 'warm', config)
    const pid = readLog(logPath).find((entry) => entry.event === 'spawn')?.pid
    expect(pid).toBeDefined()
    expect(() => process.kill(pid as number, 0)).not.toThrow()
    await driver.shutdown()
    await waitFor(() => {
      try {
        process.kill(pid as number, 0)
        return false
      } catch {
        return true
      }
    })
  })

  it('clears session invalidation state on shutdown', async () => {
    const pool = new AcpProcessPool()
    await pool.disposeSession('disposed-session')
    expect(pool.generationForSession('disposed-session')).toBe(1)
    const internals = pool as unknown as {
      disposedSessions: Set<string>
      sessionGenerations: Map<string, number>
    }
    expect(internals.disposedSessions.has('disposed-session')).toBe(true)
    await pool.shutdown()
    expect(pool.isClosed).toBe(true)
    expect(pool.generationForSession('disposed-session')).toBe(0)
    expect(internals.disposedSessions.size).toBe(0)
    expect(internals.sessionGenerations.size).toBe(0)
  })

  it('evicts the least-recently-used idle process beyond the limit', async () => {
    const dir = tempDir()
    const logPath = join(dir, 'acp.log')
    const driver = makeDriver({ maxIdleProcesses: 2 })
    const config = { keepAliveMs: 5000, env: { ACP_POOL_LOG: logPath } }
    await runTurn(driver, 'one', config)
    await runTurn(driver, 'two', config)
    await runTurn(driver, 'three', config)
    const spawns = readLog(logPath).filter((entry) => entry.event === 'spawn')
    expect(spawns).toHaveLength(3)
    const newestTwo = spawns.slice(1).map((entry) => entry.pid as number)
    const oldest = spawns[0]?.pid as number
    await waitFor(() => {
      try {
        process.kill(oldest, 0)
        return false
      } catch {
        return true
      }
    })
    for (const pid of newestTwo) {
      expect(() => process.kill(pid, 0)).not.toThrow()
    }
  })
})
