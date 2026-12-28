import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import type { SecurityMode } from '@any-agent-alexa/core'

export interface AcpPoolKeyInput {
  command: string
  args: readonly string[]
  cwd?: string
  securityMode: SecurityMode
  sessionMode?: string
  model?: string
  effort?: string
  requireMidRunPin?: boolean
  antigravityDialect?: boolean
  deferReadOnlyExecuteStub?: boolean
  env?: Record<string, string>
  mcpServers?: readonly unknown[]
  sessionId: string
}

export interface PoolableAcpConnection {
  readonly child: ChildProcess
  readonly sessionId: string
  isAlive(): boolean
  terminate(): Promise<void>
}

export function buildAcpPoolKey(input: AcpPoolKeyInput): string {
  const sortedEnv = Object.entries(input.env ?? {}).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  const canonical = {
    command: input.command,
    args: [...input.args],
    cwd: resolve(input.cwd ?? process.cwd()),
    securityMode: input.securityMode,
    sessionMode: input.sessionMode ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    requireMidRunPin: input.requireMidRunPin === true,
    antigravityDialect: input.antigravityDialect === true,
    deferReadOnlyExecuteStub: input.deferReadOnlyExecuteStub === true,
    env: sortedEnv,
    mcpServers: input.mcpServers ?? [],
    sessionId: input.sessionId,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export interface AcpProcessPoolOptions {
  maxIdleProcesses?: number
}

interface IdleEntry<T extends PoolableAcpConnection> {
  connection: T
  timer: NodeJS.Timeout
  detach: () => void
}

export class AcpProcessPool<
  T extends PoolableAcpConnection = PoolableAcpConnection,
> {
  private readonly maxIdleProcesses: number
  private readonly idle = new Map<string, IdleEntry<T>>()
  private readonly sessionGenerations = new Map<string, number>()
  private readonly disposedSessions = new Set<string>()
  private closed = false

  constructor(options: AcpProcessPoolOptions = {}) {
    this.maxIdleProcesses = Math.max(1, options.maxIdleProcesses ?? 4)
  }

  get idleCount(): number {
    return this.idle.size
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Monotonic invalidation token bumped by disposeSession(sessionId). */
  generationForSession(sessionId: string): number {
    return this.sessionGenerations.get(sessionId) ?? 0
  }

  acquire(key: string): T | undefined {
    if (this.closed) {
      return undefined
    }
    const entry = this.idle.get(key)
    if (entry === undefined) {
      return undefined
    }
    this.idle.delete(key)
    clearTimeout(entry.timer)
    entry.detach()
    if (
      !entry.connection.isAlive() ||
      (entry.connection.sessionId !== '' &&
        this.disposedSessions.has(entry.connection.sessionId))
    ) {
      void entry.connection.terminate().catch(() => undefined)
      return undefined
    }
    return entry.connection
  }

  release(
    key: string,
    connection: T,
    keepAliveMs: number,
    expectedGeneration?: number,
  ): void {
    const currentGeneration =
      connection.sessionId === ''
        ? 0
        : this.generationForSession(connection.sessionId)
    const invalidated =
      expectedGeneration === undefined
        ? connection.sessionId !== '' &&
          this.disposedSessions.has(connection.sessionId)
        : expectedGeneration !== currentGeneration
    if (
      this.closed ||
      invalidated ||
      keepAliveMs <= 0 ||
      !connection.isAlive()
    ) {
      void connection.terminate().catch(() => undefined)
      return
    }
    if (expectedGeneration !== undefined && connection.sessionId !== '') {
      this.disposedSessions.delete(connection.sessionId)
    }
    const existing = this.idle.get(key)
    if (existing !== undefined) {
      this.removeEntry(key, true)
    }
    const timer = setTimeout(() => {
      this.removeEntry(key, true)
    }, keepAliveMs)
    timer.unref?.()
    const onGone = (): void => {
      const current = this.idle.get(key)
      if (current?.connection === connection) {
        this.removeEntry(key, true)
      }
    }
    connection.child.once('exit', onGone)
    connection.child.once('error', onGone)
    const detach = (): void => {
      connection.child.removeListener('exit', onGone)
      connection.child.removeListener('error', onGone)
    }
    this.idle.set(key, { connection, timer, detach })
    while (this.idle.size > this.maxIdleProcesses) {
      const oldestKey = this.idle.keys().next().value as string | undefined
      if (oldestKey === undefined) {
        break
      }
      this.removeEntry(oldestKey, true)
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    this.sessionGenerations.set(
      sessionId,
      this.generationForSession(sessionId) + 1,
    )
    this.disposedSessions.add(sessionId)
    const matches: IdleEntry<T>[] = []
    for (const [key, entry] of [...this.idle.entries()]) {
      if (entry.connection.sessionId === sessionId) {
        this.idle.delete(key)
        matches.push(entry)
      }
    }
    await Promise.allSettled(
      matches.map(async (entry) => {
        clearTimeout(entry.timer)
        entry.detach()
        await entry.connection.terminate()
      }),
    )
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const entries = [...this.idle.values()]
    this.idle.clear()
    this.sessionGenerations.clear()
    this.disposedSessions.clear()
    await Promise.allSettled(
      entries.map(async (entry) => {
        clearTimeout(entry.timer)
        entry.detach()
        await entry.connection.terminate()
      }),
    )
  }

  private removeEntry(key: string, terminate: boolean): void {
    const entry = this.idle.get(key)
    if (entry === undefined) {
      return
    }
    this.idle.delete(key)
    clearTimeout(entry.timer)
    entry.detach()
    if (terminate) {
      void entry.connection.terminate().catch(() => undefined)
    }
  }
}
