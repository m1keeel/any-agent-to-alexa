import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  DriverError,
  JobManager,
  PolicyEngine,
  SqliteStore,
  formatSwitchFailureDetail,
  hashPin,
  message,
  type AgentDriver,
  type BridgeConfig,
  type JobRecord,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []
const tempDirs: string[] = []

function trackPinVerification(): () => Promise<boolean> {
  const original = PolicyEngine.prototype.verifyUserPin
  let last: Promise<boolean> | undefined
  vi.spyOn(PolicyEngine.prototype, 'verifyUserPin').mockImplementation(
    function (this: PolicyEngine, pin: string) {
      last = original.call(this, pin)
      return last
    },
  )
  return () => {
    if (last === undefined) {
      throw new Error('verifyUserPin was not called')
    }
    return last
  }
}

function setup(options: {
  driver: AgentDriver
  syncBudgetMs?: number
  jobTimeoutMs?: number
  sessions?: { resetOnLaunch?: boolean; ttlMs?: number }
  storeNow?: () => string
  configure?: (input: Record<string, unknown>) => void
}): { manager: JobManager; store: SqliteStore; config: BridgeConfig } {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: 'read-only',
      jobTimeoutMs: options.jobTimeoutMs ?? 5000,
    }
    if (options.sessions !== undefined) {
      input['sessions'] = options.sessions
    }
    options.configure?.(input)
  })
  const store = new SqliteStore(
    ':memory:',
    options.storeNow !== undefined ? { now: options.storeNow } : {},
  )
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: { getDriver: () => options.driver },
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config }
}

function handle(
  cancel: () => Promise<void> = async () => undefined,
): RunHandle {
  return { cancel }
}

function fakeDriver(
  start: (
    input: RunInput,
    emit: (event: NormalizedEvent) => void,
  ) => Promise<RunHandle>,
): AgentDriver {
  return {
    kind: 'generic-cli',
    capabilities: {
      streaming: true,
      resumeSession: false,
      cancel: true,
      readOnlyFlag: false,
      approvalGate: false,
    },
    async healthcheck() {
      return { ok: true }
    },
    startRun(input, _config, emit) {
      return start(input, emit)
    },
  }
}

function insertJob(
  store: SqliteStore,
  status: JobRecord['status'],
  userId = 'u1',
): JobRecord {
  const now = new Date().toISOString()
  const job: JobRecord = {
    id: `job-${status}-${Math.random().toString(36).slice(2)}`,
    userId,
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
    deviceId: null,
    locale: null,
    prompt: 'active job',
    securityMode: 'read-only',
    status,
    progressSummary: null,
    lastToolName: null,
    toolCallCount: 0,
    rawResult: null,
    spokenResult: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  }
  store.insertJob(job)
  return job
}

afterEach(async () => {
  try {
    for (const manager of managers.splice(0)) {
      await manager.shutdown()
    }
    for (const store of stores.splice(0)) {
      store.close()
    }
  } finally {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
    vi.useRealTimers()
  }
})

beforeEach(() => {
  vi.useFakeTimers()
})

describe('JobManager', () => {
  it('returns a fast answer within the sync budget and stores the session', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'session_bound', externalSessionId: 'session-42' })
        emit({ type: 'progress', summary: 'Running tests', toolName: 'Bash' })
        emit({ type: 'completed', rawText: '**All tests pass.**' })
      }, 10)
      return handle(async () => {
        cancelCalls += 1
      })
    })
    const { manager, store } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise

    expect(result.outcome).toBe('completed')
    expect(result.jobId).toBeDefined()
    expect(result.speechText).toBe('All tests pass.')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('completed')
    expect(job?.rawResult).toContain('All tests pass')
    expect(store.getSession('u1', 'claude', '')).toBe('session-42')
    expect(store.getUserContext('u1')?.lastJobId).toBe(result.jobId)
    expect(cancelCalls).toBe(0)
  })

  it('returns pending after the budget and completes in the background', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'Background answer.' })
      }, 1150)
      return handle()
    })
    const { manager, store } = setup({ driver, syncBudgetMs: 1000 })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'slow task',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')
    expect(result.jobId).toBeDefined()
    expect(result.speechText).toContain('working')

    await vi.advanceTimersByTimeAsync(150)
    expect(store.getJob(result.jobId ?? '')?.status).toBe('completed')

    const status = await manager.getStatus('u1', 'en-US')
    expect(status.found).toBe(true)
    expect(status.status).toBe('completed')
    expect(status.speechText).toBe('Background answer.')

    const finalResult = await manager.getResult('u1', 'en-US')
    expect(finalResult.speechText).toBe('Background answer.')
  })

  it('rejects a concurrent job for the same user and agent', async () => {
    let startCalls = 0
    const driver = fakeDriver(async () => {
      startCalls += 1
      return handle()
    })
    const { manager, store } = setup({ driver, syncBudgetMs: 1000 })

    const firstPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'first',
    })
    await vi.advanceTimersByTimeAsync(50)
    const second = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'second',
    })
    expect(second.outcome).toBe('already_running')
    expect(second.errorCode).toBeUndefined()

    await vi.advanceTimersByTimeAsync(950)
    const first = await firstPromise
    expect(first.outcome).toBe('pending')
    expect(second.jobId).toBe(first.jobId)
    expect(startCalls).toBe(1)
    expect(store.listJobs()).toHaveLength(1)
  })

  it('sanitizes traversal paths before storing progress and approval summaries', async () => {
    const workspace = '/tmp/aata-onboarding-test/workspace'
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'progress',
          summary:
            'File ../../../../tmp/aata-onboarding-test/workspace/src/app.ts',
          toolName: 'edit',
        })
        emit({
          type: 'needs_approval',
          approvalId: 'approval-path',
          summary:
            'Write ../../../../tmp/aata-onboarding-test/workspace/notas.txt.',
        })
      }, 10)
      return handle()
    })
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        input['workspaces'] = {
          dev: {
            path: workspace,
            displayName: 'Dev',
            aliases: ['dev'],
          },
        }
      },
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit a file',
      workspaceHint: 'dev',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.progressSummary).toBe('File src/app.ts')
    expect(job?.errorMessage).toBe('Write approval denied: Write notas.txt.')
    expect(job?.errorMessage).not.toContain('../')
  })

  it('applies progress updates without incrementing the tool counter', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'progress',
          summary: 'write',
          toolName: 'write',
        })
        emit({
          type: 'progress',
          summary: 'write: notas.txt',
          toolName: 'write',
          target: 'notas.txt',
          targetKind: 'file',
          isUpdate: true,
        })
        emit({ type: 'completed', rawText: 'done' })
      }, 10)
      return handle()
    })
    const { manager, store } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit a file',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise

    expect(result.outcome).toBe('completed')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.toolCallCount).toBe(1)
    expect(job?.progressSummary).toBe('write: notas.txt')
    expect(job?.lastToolName).toBe('write')
    expect(job?.lastProgressTarget).toBe('notas.txt')
    expect(job?.lastProgressTargetKind).toBe('file')
  })

  it('keeps sensitive progress update targets null', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'progress',
          summary: 'write',
          toolName: 'write',
        })
        emit({
          type: 'progress',
          summary: 'write',
          toolName: 'write',
          target: '/repo/.env',
          targetKind: 'file',
          isUpdate: true,
        })
        emit({ type: 'completed', rawText: 'done' })
      }, 10)
      return handle()
    })
    const { manager, store } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit a file',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise

    expect(result.outcome).toBe('completed')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.toolCallCount).toBe(1)
    expect(job?.lastProgressTarget).toBeNull()
    expect(job?.lastProgressTargetKind).toBeNull()
  })

  it('persists sanitized approval summaries in confirm-write mode', async () => {
    const workspace = '/tmp/aata-onboarding-test/workspace'
    const driver: AgentDriver = {
      ...fakeDriver(async (_input, emit) => {
        setTimeout(() => {
          emit({
            type: 'needs_approval',
            approvalId: 'approval-path',
            summary:
              'Write ../../../../tmp/aata-onboarding-test/workspace/notas.txt.',
          })
        }, 20)
        return {
          cancel: async () => undefined,
          respondApproval: async () => undefined,
        }
      }),
      capabilities: {
        streaming: true,
        resumeSession: false,
        cancel: true,
        readOnlyFlag: false,
        approvalGate: true,
      },
    }
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        input['security'] = hashPin('1234')
        const agents = input['agents'] as Record<
          string,
          Record<string, unknown>
        >
        agents['claude']!['securityMode'] = 'confirm-write'
        input['workspaces'] = {
          dev: {
            path: workspace,
            displayName: 'Dev',
            aliases: ['dev'],
          },
        }
      },
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit a file',
      workspaceHint: 'dev',
    })
    expect(ask.outcome).toBe('needs_approval')
    expect(ask.approvalId).toBeDefined()

    const lastVerify = trackPinVerification()
    const confirmPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await lastVerify()
    await vi.advanceTimersByTimeAsync(20)
    const confirmed = await confirmPromise
    expect(confirmed.outcome).toBe('needs_approval')
    const job = store.getJob(ask.jobId ?? '')
    expect(job?.status).toBe('needs_approval')
    expect(job?.progressSummary).toBe('Write notas.txt.')
    const pending = store.listPendingApprovals({ status: 'pending' })
    expect(pending).toHaveLength(1)
    expect(pending[0]?.summary).toBe('Write notas.txt.')
  })

  it('fails closed when a read-only driver requests approval', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'a1',
          summary: 'write file',
        })
      }, 20)
      return handle(async () => {
        cancelCalls += 1
      })
    })
    const { manager, store } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })
    await vi.advanceTimersByTimeAsync(20)
    const result = await resultPromise
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('failed')
    expect(job?.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    expect(cancelCalls).toBeGreaterThan(0)
  })

  it('fails closed when the transcript names a disabled agent', async () => {
    let startCalls = 0
    const driver = fakeDriver(async (_input, emit) => {
      startCalls += 1
      emit({ type: 'completed', rawText: 'should not run' })
      return handle()
    })
    const { manager } = setup({
      driver,
      configure: (input) => {
        const agents = input['agents'] as Record<
          string,
          Record<string, unknown>
        >
        agents['offline'] = {
          driver: 'generic-cli',
          displayName: 'Offline Agent',
          aliases: ['offline'],
          enabled: false,
          driverConfig: {},
        }
      },
    })

    const parsed = manager.parseAgentPrompt('Offline Agent, check the tests')
    expect(parsed).toEqual({ agentHint: 'offline', prompt: 'check the tests' })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: parsed.prompt,
      ...(parsed.agentHint !== undefined
        ? { agentHint: parsed.agentHint }
        : {}),
    })
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('AGENT_NOT_FOUND')
    expect(startCalls).toBe(0)
  })

  it('rejects confirm-write without a configured PIN before creating a job', async () => {
    let startCalls = 0
    const driver = fakeDriver(async () => {
      startCalls += 1
      return handle()
    })
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        const agents = input['agents'] as Record<
          string,
          Record<string, unknown>
        >
        agents['claude']!['securityMode'] = 'confirm-write'
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'escribe un archivo',
    })
    expect(result.outcome).toBe('rejected')
    expect(result.errorCode).toBe('PIN_NOT_CONFIGURED')
    expect(startCalls).toBe(0)
    expect(store.listJobs()).toHaveLength(0)
    const audit = store.listAuditLogs()
    expect(audit[0]?.['outcome']).toBe('denied')
  })

  it('cancels an active job and marks it cancelled', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async () =>
      handle(async () => {
        cancelCalls += 1
      }),
    )
    const { manager, store } = setup({ driver, syncBudgetMs: 1000 })

    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'long task',
    })
    await vi.advanceTimersByTimeAsync(50)
    const cancelResult = await manager.cancel('u1', 'en-US')
    expect(cancelResult.cancelled).toBe(true)
    expect(cancelCalls).toBe(1)

    const askResult = await askPromise
    expect(askResult.outcome).toBe('error')
    expect(askResult.errorCode).toBe('JOB_CANCELLED')
    const job = store.findLatestActiveJob('u1')
    expect(job).toBeNull()
    expect(store.getJob(cancelResult.jobId ?? '')?.status).toBe('cancelled')
  })

  it('times out a hung job and cancels the driver', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async () =>
      handle(async () => {
        cancelCalls += 1
      }),
    )
    const { manager, store } = setup({
      driver,
      syncBudgetMs: 1000,
      jobTimeoutMs: 5000,
    })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'never finishes',
    })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await resultPromise
    expect(result.outcome).toBe('pending')

    await vi.advanceTimersByTimeAsync(5000)
    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('failed')
    expect(job?.errorCode).toBe('JOB_TIMEOUT')
    expect(cancelCalls).toBeGreaterThan(0)
  })

  it.each([
    ['ANTIGRAVITY_BINARY_NOT_FOUND', 'antigravityBinaryNotFound'],
    [
      'ANTIGRAVITY_VERSION_DETECTION_FAILED',
      'antigravityVersionDetectionFailed',
    ],
    ['ANTIGRAVITY_VERSION_UNSUPPORTED', 'antigravityVersionUnsupported'],
    ['ANTIGRAVITY_CONFIG_INVALID', 'antigravityConfigInvalid'],
    ['ANTIGRAVITY_AUTH_REQUIRED', 'antigravityAuthRequired'],
    ['ANTIGRAVITY_QUOTA_EXCEEDED', 'antigravityQuotaExceeded'],
    ['ANTIGRAVITY_VERIFICATION_REQUIRED', 'antigravityVerificationRequired'],
    ['ANTIGRAVITY_MODEL_INVALID', 'antigravityModelInvalid'],
    ['ANTIGRAVITY_OPTION_UNSUPPORTED', 'antigravityOptionUnsupported'],
    ['ANTIGRAVITY_PROVIDER_ERROR', 'antigravityProviderError'],
    ['ACP_MODEL_INVALID', 'acpModelInvalid'],
    ['ACP_OPTION_UNSUPPORTED', 'acpOptionUnsupported'],
  ] as const)(
    'speaks localized speech for %s in English and Spanish',
    async (code, key) => {
      for (const locale of ['en-US', 'es-ES']) {
        const driver = fakeDriver(async (_input, emit) => {
          setTimeout(() => {
            emit({
              type: 'error',
              code,
              message: 'boom',
              recoverable: true,
            })
          }, 10)
          return handle()
        })
        const { manager } = setup({ driver })
        const resultPromise = manager.ask({
          userId: 'u1',
          locale,
          query: 'test',
        })
        await vi.advanceTimersByTimeAsync(10)
        const result = await resultPromise
        expect(result.outcome).toBe('error')
        expect(result.errorCode).toBe(code)
        expect(result.speechText).toBe(message(locale, key))
        expect(result.speechText).not.toBe(message(locale, 'genericError'))
      }
    },
  )

  it('reports driver errors and localized status', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'error',
          code: 'FAKE_ERROR',
          message: 'boom',
          recoverable: false,
        })
      }, 10)
      return handle()
    })
    const { manager, store } = setup({ driver })

    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'falla',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('FAKE_ERROR')
    expect(result.speechText.length).toBeGreaterThan(0)
    expect(store.getJob(result.jobId ?? '')?.status).toBe('failed')
  })

  it('switches context and persists the active agent', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, config, store } = setup({
      driver,
      configure: (input) => {
        input['agents'] = {
          claude: {
            driver: 'claude-code',
            displayName: 'Claude Code',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {},
          },
          opencode: {
            driver: 'opencode',
            displayName: 'OpenCode',
            aliases: ['open code'],
            enabled: true,
            driverConfig: {},
          },
        }
      },
    })
    expect(config.agents['opencode']).toBeDefined()

    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      agentHint: 'open code',
    })
    expect(result.ok).toBe(true)
    expect(result.agentId).toBe('opencode')
    expect(result.speechText).toContain('OpenCode')
    expect(store.getUserContext('u1')?.activeAgentId).toBe('opencode')
  })

  it('does not reuse the agent session across a LaunchRequest reset', async () => {
    let runs = 0
    const seenSessions: Array<string | undefined> = []
    const driver = fakeDriver(async (input, emit) => {
      runs += 1
      seenSessions.push(input.externalSessionId)
      emit({ type: 'session_bound', externalSessionId: `session-${runs}` })
      emit({ type: 'completed', rawText: `answer ${runs}` })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: true },
    })

    const first = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'first',
    })
    expect(first.outcome).toBe('completed')
    expect(store.getSession('u1', 'claude', '')).toBe('session-1')

    await manager.startConversation('u1')
    expect(store.getSession('u1', 'claude', '')).toBeNull()

    const second = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'second',
    })
    expect(second.outcome).toBe('completed')
    expect(seenSessions).toEqual([undefined, undefined])
    expect(store.getSession('u1', 'claude', '')).toBe('session-2')
  })

  it('keeps ResultIntent working after a LaunchRequest reset', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'session_bound', externalSessionId: 'session-1' })
      emit({ type: 'completed', rawText: 'Previous answer.' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: true },
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'first',
    })
    expect(ask.outcome).toBe('completed')

    await manager.startConversation('u1')
    expect(store.getSession('u1', 'claude', '')).toBeNull()
    expect(store.getUserContext('u1')?.lastJobId).toBe(ask.jobId)

    const result = await manager.getResult('u1', 'en-US')
    expect(result.found).toBe(true)
    expect(result.speechText).toBe('Previous answer.')
  })

  it('NewConversationIntent clears the session and the last-job pointer', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'session_bound', externalSessionId: 'session-1' })
      emit({ type: 'completed', rawText: 'Stored answer.' })
      return handle()
    })
    const { manager, store } = setup({ driver })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'first',
    })
    expect(ask.outcome).toBe('completed')

    const reset = await manager.newConversation('u1')
    expect(reset).toEqual({ sessionsCleared: 1, lastJobCleared: true })
    expect(store.getSession('u1', 'claude', '')).toBeNull()
    expect(store.getUserContext('u1')?.lastJobId).toBeNull()

    const result = await manager.getResult('u1', 'en-US')
    expect(result.found).toBe(false)
    // The job and its stored result survive; only the pointer is cleared.
    expect(store.listJobs()).toHaveLength(1)
    expect(store.getJob(ask.jobId ?? '')?.rawResult).toBe('Stored answer.')
  })

  it('does not clear sessions on launch by default', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({ driver })
    store.upsertSession('u1', 'claude', '', 'kept-session')

    const reset = await manager.startConversation('u1')
    expect(reset.sessionsCleared).toBe(0)
    expect(store.getSession('u1', 'claude', '')).toBe('kept-session')
  })

  it('honors sessions.resetOnLaunch=false', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: false },
    })
    store.upsertSession('u1', 'claude', '', 'kept-session')

    const reset = await manager.startConversation('u1')
    expect(reset.sessionsCleared).toBe(0)
    expect(store.getSession('u1', 'claude', '')).toBe('kept-session')
  })

  it('records the observed deviceId even when resetOnLaunch is false', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: false },
    })
    store.upsertSession('u1', 'claude', '', 'kept-session')

    const reset = await manager.startConversation(
      'u1',
      '  amzn1.ask.device.echo  ',
    )
    expect(reset.sessionsCleared).toBe(0)
    expect(store.getSession('u1', 'claude', '')).toBe('kept-session')
    expect(store.getUserContext('u1')?.lastDeviceId).toBe(
      'amzn1.ask.device.echo',
    )
    expect(store.getLastObservedDevice()).toMatchObject({
      userId: 'u1',
      deviceId: 'amzn1.ask.device.echo',
    })
  })

  it('records the observed deviceId even while an active job blocks session reset', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: true },
    })
    store.upsertSession('u1', 'claude', '', 'kept-session')
    insertJob(store, 'running')

    const reset = await manager.startConversation(
      'u1',
      'amzn1.ask.device.active',
    )
    expect(reset.sessionsCleared).toBe(0)
    expect(store.getSession('u1', 'claude', '')).toBe('kept-session')
    expect(store.getUserContext('u1')?.lastDeviceId).toBe(
      'amzn1.ask.device.active',
    )
  })

  it('ignores blank deviceId values on startConversation', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({ driver })
    store.upsertUserContext('u1', { lastDeviceId: 'previous-device' })

    await manager.startConversation('u1', '   ')
    expect(store.getUserContext('u1')?.lastDeviceId).toBe('previous-device')

    const fresh = setup({ driver })
    await fresh.manager.startConversation('u1', '')
    expect(fresh.store.getUserContext('u1')?.lastDeviceId ?? null).toBeNull()
    expect(fresh.store.getLastObservedDevice()).toBeNull()
  })

  it.each(['running', 'needs_approval'] as const)(
    'preserves sessions when resetOnLaunch=true and a %s job is active',
    async (status) => {
      const driver = fakeDriver(async (_input, emit) => {
        emit({ type: 'completed', rawText: 'ok' })
        return handle()
      })
      const { manager, store } = setup({
        driver,
        sessions: { resetOnLaunch: true },
      })
      store.upsertSession('u1', 'claude', '', 'kept-session')
      insertJob(store, status)

      const reset = await manager.startConversation('u1')
      expect(reset.sessionsCleared).toBe(0)
      expect(store.getSession('u1', 'claude', '')).toBe('kept-session')
    },
  )

  it('clears sessions on launch when resetOnLaunch=true and the latest job is terminal', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { resetOnLaunch: true },
    })
    store.upsertSession('u1', 'claude', '', 'old-session')
    insertJob(store, 'completed')

    const reset = await manager.startConversation('u1')
    expect(reset.sessionsCleared).toBe(1)
    expect(store.getSession('u1', 'claude', '')).toBeNull()
  })

  it('ignores and deletes an expired agent session when ttlMs is set', async () => {
    let seenSession: string | undefined
    const driver = fakeDriver(async (input, emit) => {
      seenSession = input.externalSessionId
      emit({ type: 'session_bound', externalSessionId: 'fresh-session' })
      emit({ type: 'completed', rawText: 'fresh' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { ttlMs: 1000 },
      storeNow: () => '2020-01-01T00:00:00.000Z',
    })
    store.upsertSession('u1', 'claude', '', 'stale-session')

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'new topic',
    })
    expect(result.outcome).toBe('completed')
    expect(seenSession).toBeUndefined()
    expect(store.getSession('u1', 'claude', '')).toBe('fresh-session')
  })

  it('never expires sessions when ttlMs is 0', async () => {
    let seenSession: string | undefined
    const driver = fakeDriver(async (input, emit) => {
      seenSession = input.externalSessionId
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      sessions: { ttlMs: 0 },
      storeNow: () => '2020-01-01T00:00:00.000Z',
    })
    store.upsertSession('u1', 'claude', '', 'old-but-valid')

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'follow up',
    })
    expect(result.outcome).toBe('completed')
    expect(seenSession).toBe('old-but-valid')
  })

  it('only exposes status for the owning user', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'private answer' })
      return handle()
    })
    const { manager } = setup({ driver })
    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'hi',
    })
    const foreign = await manager.getStatus('u2', 'en-US')
    expect(foreign.found).toBe(false)
    const missing = await manager.getStatus('u2', 'en-US', result.jobId)
    expect(missing.found).toBe(false)
  })

  it('fails the job when driver.startRun throws', async () => {
    const driver: AgentDriver = {
      kind: 'generic-cli',
      capabilities: {
        streaming: false,
        resumeSession: false,
        cancel: true,
        readOnlyFlag: false,
        approvalGate: false,
      },
      async healthcheck() {
        return { ok: true }
      },
      async startRun() {
        throw new Error('cannot spawn')
      },
    }
    const { manager, store } = setup({ driver })
    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'boom',
    })
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('DRIVER_START_FAILED')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('failed')
    expect(job?.errorCode).toBe('DRIVER_START_FAILED')
    expect(job?.errorMessage).toContain('cannot spawn')
  })

  it('preserves typed driver error codes and speaks a localized action', async () => {
    const driver: AgentDriver = {
      kind: 'opencode',
      capabilities: {
        streaming: false,
        resumeSession: false,
        cancel: true,
        readOnlyFlag: false,
        approvalGate: false,
      },
      async healthcheck() {
        return { ok: true }
      },
      async startRun() {
        throw new DriverError(
          'OPENCODE_TRANSPORT_MISMATCH',
          'transport=http requires OpenCode 1.x',
        )
      },
    }
    const { manager, store } = setup({ driver })
    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'hola',
    })

    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('OPENCODE_TRANSPORT_MISMATCH')
    expect(result.speechText).toContain('ACP')
    expect(store.getJob(result.jobId ?? '')?.errorCode).toBe(
      'OPENCODE_TRANSPORT_MISMATCH',
    )
  })

  it('shuts down active runs', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async () =>
      handle(async () => {
        cancelCalls += 1
      }),
    )
    const { manager, store } = setup({ driver, syncBudgetMs: 1000 })
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'hang',
    })
    await vi.advanceTimersByTimeAsync(50)
    await manager.shutdown()
    const result = await askPromise
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('JOB_CANCELLED')
    expect(cancelCalls).toBe(1)
    expect(store.countActiveJobs()).toBe(0)
  })

  it('audits failed context switches with a sanitized single-line detail', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        input['agents'] = {
          claude: {
            driver: 'claude-code',
            displayName: 'Claude Code',
            aliases: ['claude'],
            enabled: true,
            driverConfig: {},
          },
        }
      },
    })
    const result = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'agente\n   spotify',
    })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('AGENT_NOT_FOUND')
    const rejected = store
      .listAuditLogs(20)
      .find(
        (log) =>
          log['action'] === 'switch_context' && log['outcome'] === 'rejected',
      )
    expect(rejected).toMatchObject({
      user_id: 'u1',
      intent_name: 'SwitchContextIntent',
      action: 'switch_context',
      outcome: 'rejected',
      detail: 'AGENT_NOT_FOUND: agente spotify',
    })
  })
})

describe('formatSwitchFailureDetail', () => {
  it('collapses whitespace, omits empty hints and caps at 200 characters', () => {
    expect(
      formatSwitchFailureDetail('AGENT_NOT_FOUND', {
        targetHint: '  agente\n\tspotify  ',
      }),
    ).toBe('AGENT_NOT_FOUND: agente spotify')
    expect(formatSwitchFailureDetail('WORKSPACE_NOT_FOUND', {})).toBe(
      'WORKSPACE_NOT_FOUND',
    )
    expect(
      formatSwitchFailureDetail('WORKSPACE_NOT_FOUND', {
        workspaceHint: '   ',
        agentHint: '',
      }),
    ).toBe('WORKSPACE_NOT_FOUND')
    const capped = formatSwitchFailureDetail('AGENT_NOT_FOUND', {
      targetHint: 'x'.repeat(300),
    })
    expect(capped).toHaveLength(200)
    expect(capped.startsWith('AGENT_NOT_FOUND: ')).toBe(true)
  })
})

describe('workspace default agent adoption and sticky restart', () => {
  function workspaceDefaultConfig(): BridgeConfig {
    return makeConfig((input) => {
      ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 1000
      input['defaults'] = {
        agentId: 'agy',
        securityMode: 'read-only',
        jobTimeoutMs: 5000,
      }
      input['agents'] = {
        agy: {
          driver: 'antigravity',
          displayName: 'Antigravity',
          aliases: ['agy', 'antigravity'],
          enabled: true,
          driverConfig: {},
        },
        opencode: {
          driver: 'opencode',
          displayName: 'OpenCode',
          aliases: ['open code'],
          enabled: true,
          driverConfig: {},
        },
      }
      input['workspaces'] = {
        labpin: {
          path: '/tmp/labpin',
          displayName: 'Labpin',
          aliases: ['labpin'],
          defaultAgentId: 'opencode',
          securityModeOverrides: {},
        },
        'sin-default': {
          path: '/tmp/sin-default',
          displayName: 'Sin Default',
          aliases: ['sin-default'],
          securityModeOverrides: {},
        },
      }
    })
  }

  function restartableManager(
    dbPath: string,
    config: BridgeConfig,
    driver: AgentDriver,
  ): { manager: JobManager; store: SqliteStore } {
    const store = new SqliteStore(dbPath)
    const resolver = new AgentWorkspaceResolver(config, store)
    const manager = new JobManager({
      config,
      store,
      resolver,
      registry: { getDriver: () => driver },
    })
    stores.push(store)
    managers.push(manager)
    return { manager, store }
  }

  it('preserves sticky agent across restart and adopts workspace default on explicit switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aata-track2-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'aata.sqlite')
    const config = workspaceDefaultConfig()
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'ok' })
      }, 10)
      return handle()
    })

    const firstStore = new SqliteStore(dbPath)
    firstStore.upsertUserContext('u1', {
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })
    firstStore.close()

    const { manager, store } = restartableManager(dbPath, config, driver)
    await manager.startConversation('u1')
    expect(store.getUserContext('u1')).toMatchObject({
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })

    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'hello',
    })
    await vi.advanceTimersByTimeAsync(10)
    const ask = await askPromise
    expect(ask.outcome).toBe('completed')
    expect(ask.agentId).toBe('agy')
    expect(ask.workspaceId).toBe('labpin')
    expect(store.getUserContext('u1')).toMatchObject({
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })

    const switched = await manager.switchContext({
      userId: 'u1',
      locale: 'es-ES',
      targetHint: 'proyecto labpin',
    })
    expect(switched.ok).toBe(true)
    expect(switched.agentId).toBe('opencode')
    expect(switched.workspaceId).toBe('labpin')
    expect(switched.speechText).toBe(
      message('es-ES', 'contextSwitchedWorkspaceDefaultLive', {
        agent: 'OpenCode',
        workspace: 'Labpin',
      }),
    )
    expect(store.getUserContext('u1')).toMatchObject({
      activeAgentId: 'opencode',
      activeWorkspaceId: 'labpin',
    })
  })

  it('keeps the sticky agent when the switched workspace has no default agent', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const { manager, store } = setup({
      driver,
      configure: (input) => {
        ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 1000
        input['defaults'] = {
          agentId: 'agy',
          securityMode: 'read-only',
          jobTimeoutMs: 5000,
        }
        input['agents'] = {
          agy: {
            driver: 'antigravity',
            displayName: 'Antigravity',
            aliases: ['agy', 'antigravity'],
            enabled: true,
            driverConfig: {},
          },
          opencode: {
            driver: 'opencode',
            displayName: 'OpenCode',
            aliases: ['open code'],
            enabled: true,
            driverConfig: {},
          },
        }
        input['workspaces'] = {
          labpin: {
            path: '/tmp/labpin',
            displayName: 'Labpin',
            aliases: ['labpin'],
            defaultAgentId: 'opencode',
            securityModeOverrides: {},
          },
          'sin-default': {
            path: '/tmp/sin-default',
            displayName: 'Sin Default',
            aliases: ['sin-default'],
            securityModeOverrides: {},
          },
        }
      },
    })
    store.upsertUserContext('u1', {
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })
    const switched = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'project sin-default',
    })
    expect(switched.ok).toBe(true)
    expect(switched.agentId).toBe('agy')
    expect(switched.workspaceId).toBe('sin-default')
    expect(switched.speechText).toBe(
      message('en-US', 'contextSwitchedWorkspaceLive', {
        agent: 'Antigravity',
        workspace: 'Sin Default',
      }),
    )
    expect(store.getUserContext('u1')).toMatchObject({
      activeAgentId: 'agy',
      activeWorkspaceId: 'sin-default',
    })
  })

  it('honors an explicit agent even when the workspace has a default agent', async () => {
    const config = workspaceDefaultConfig()
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const dir = mkdtempSync(join(tmpdir(), 'aata-track2-'))
    tempDirs.push(dir)
    const { manager, store } = restartableManager(
      join(dir, 'aata.sqlite'),
      config,
      driver,
    )
    store.upsertUserContext('u1', {
      activeAgentId: 'opencode',
      activeWorkspaceId: 'labpin',
    })
    const switched = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'agent agy in project labpin',
    })
    expect(switched.ok).toBe(true)
    expect(switched.agentId).toBe('agy')
    expect(switched.workspaceId).toBe('labpin')
    expect(switched.speechText).toBe(
      message('en-US', 'contextSwitchedWorkspaceLive', {
        agent: 'Antigravity',
        workspace: 'Labpin',
      }),
    )
    expect(store.getUserContext('u1')).toMatchObject({
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })
  })

  it('uses the workspace-default ask-new-session message when a session exists', async () => {
    const config = workspaceDefaultConfig()
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'completed', rawText: 'ok' })
      return handle()
    })
    const dir = mkdtempSync(join(tmpdir(), 'aata-track2-'))
    tempDirs.push(dir)
    const { manager, store } = restartableManager(
      join(dir, 'aata.sqlite'),
      config,
      driver,
    )
    store.upsertUserContext('u1', {
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })
    store.upsertSession('u1', 'opencode', 'labpin', 'existing-session')
    const switched = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'agent opencode in project labpin',
    })
    expect(switched.ok).toBe(true)
    expect(switched.hasExistingSession).toBe(true)
    expect(switched.speechText).toBe(
      message('en-US', 'contextSwitchedAskNewSession', {
        agent: 'OpenCode',
      }),
    )

    store.upsertUserContext('u1', {
      activeAgentId: 'agy',
      activeWorkspaceId: 'labpin',
    })
    const workspaceDefaultSwitch = await manager.switchContext({
      userId: 'u1',
      locale: 'en-US',
      targetHint: 'project labpin',
    })
    expect(workspaceDefaultSwitch.speechText).toBe(
      message('en-US', 'contextSwitchedWorkspaceDefaultAskNewSession', {
        agent: 'OpenCode',
        workspace: 'Labpin',
      }),
    )
  })
})
