import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  PolicyEngine,
  SqliteStore,
  hashPin,
  message,
  type AgentDriver,
  type AskBridgeInput,
  type BridgeConfig,
  type DriverRegistryPort,
  type JobRecord,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

interface PinGate {
  promise: Promise<boolean>
  resolve: (value: boolean) => void
}

function gatePinVerifications(): PinGate[] {
  const gates: PinGate[] = []
  vi.spyOn(PolicyEngine.prototype, 'verifyUserPin').mockImplementation(() => {
    let resolve: (value: boolean) => void = () => undefined
    const promise = new Promise<boolean>((res) => {
      resolve = res
    })
    gates.push({ promise, resolve })
    return promise
  })
  return gates
}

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

interface SetupOptions {
  driver: AgentDriver
  registry?: DriverRegistryPort
  pin?: string
  securityMode?: 'read-only' | 'confirm-write' | 'auto'
  syncBudgetMs?: number
  approvalTtlMs?: number
  maxPinAttempts?: number
}

function setup(options: SetupOptions): {
  manager: JobManager
  store: SqliteStore
  config: BridgeConfig
} {
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] =
      options.syncBudgetMs ?? 1000
    ;(input['defaults'] as Record<string, unknown>) = {
      agentId: 'claude',
      securityMode: options.securityMode ?? 'read-only',
      jobTimeoutMs: 8000,
    }
    if (options.pin !== undefined) {
      input['security'] = {
        ...hashPin(options.pin),
        ...(options.approvalTtlMs !== undefined
          ? { approvalTtlMs: options.approvalTtlMs }
          : {}),
        ...(options.maxPinAttempts !== undefined
          ? { maxPinAttempts: options.maxPinAttempts }
          : {}),
      }
    }
  })
  const store = new SqliteStore(':memory:')
  const resolver = new AgentWorkspaceResolver(config, store)
  const manager = new JobManager({
    config,
    store,
    resolver,
    registry: options.registry ?? { getDriver: () => options.driver },
  })
  stores.push(store)
  managers.push(manager)
  return { manager, store, config }
}

function fakeDriver(
  start: (
    input: RunInput,
    emit: (event: NormalizedEvent) => void,
  ) => Promise<RunHandle>,
  approvalGate = false,
): AgentDriver {
  return {
    kind: 'acp',
    capabilities: {
      streaming: true,
      resumeSession: true,
      cancel: true,
      readOnlyFlag: false,
      approvalGate,
    },
    async healthcheck() {
      return { ok: true }
    },
    startRun(input, _config, emit) {
      return start(input, emit)
    },
  }
}

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = new Date().toISOString()
  return {
    id: 'manual-job',
    userId: 'u1',
    agentId: 'claude',
    workspaceId: null,
    externalSessionId: null,
    deviceId: null,
    locale: null,
    prompt: 'do it',
    securityMode: 'confirm-write',
    status: 'needs_approval',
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
    ...overrides,
  }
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
    vi.useRealTimers()
  }
})

beforeEach(() => {
  vi.useFakeTimers()
})

describe('Pre-flight confirm-write approval', () => {
  it('returns needs_approval without starting the driver, then runs after the right PIN', async () => {
    const starts: RunInput[] = []
    const driver = fakeDriver(async (input, emit) => {
      starts.push(input)
      emit({ type: 'completed', rawText: 'File written.' })
      return { cancel: async () => undefined }
    })

    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write the config',
    })
    expect(ask.outcome).toBe('needs_approval')
    expect(ask.approvalId).toBeDefined()
    expect(ask.speechText).toBe(
      message('en-US', 'pinRequiredPreflight', { agent: 'Claude Code' }),
    )
    expect(starts).toHaveLength(0)
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('needs_approval')

    const wrong = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '0000',
    })
    expect(wrong.outcome).toBe('invalid_pin')
    expect(wrong.remainingAttempts).toBe(2)
    expect(starts).toHaveLength(0)

    const right = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(right.outcome).toBe('completed')
    expect(right.speechText).toBe('File written.')
    expect(starts).toHaveLength(1)
    expect(starts[0]?.securityMode).toBe('confirm-write')
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('completed')
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'approved',
    )
    expect(store.getPinAttemptState('u1').failedAttempts).toBe(0)
  })

  it('locks out after maxPinAttempts, cancels the job and rejects later PINs', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      maxPinAttempts: 3,
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write it',
    })
    expect(ask.outcome).toBe('needs_approval')

    const first = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1111',
    })
    expect(first.outcome).toBe('invalid_pin')
    expect(first.remainingAttempts).toBe(2)

    const second = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '2222',
    })
    expect(second.outcome).toBe('invalid_pin')
    expect(second.remainingAttempts).toBe(1)

    const third = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '3333',
    })
    expect(third.outcome).toBe('locked_out')
    expect(third.remainingAttempts).toBe(0)
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('cancelled')
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'rejected',
    )

    const lockedStatus = await manager.getStatus('u1', 'en-US')
    expect(lockedStatus.status).toBe('cancelled')
    expect(lockedStatus.speechText).toBe(message('en-US', 'pinLockedOut'))
    const lockedResult = await manager.getResult('u1', 'en-US')
    expect(lockedResult.status).toBe('cancelled')
    expect(lockedResult.speechText).toBe(message('en-US', 'pinLockedOut'))

    const afterLockout = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(afterLockout.outcome).toBe('locked_out')
    expect(afterLockout.errorCode).toBe('PIN_LOCKED_OUT')
  })

  it('expires stale approvals and cancels the associated job', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })

    const job = makeJob()
    store.insertJob(job)
    const approval = {
      id: 'expired-approval',
      jobId: job.id,
      userId: 'u1',
      agentId: 'claude',
      workspaceId: null,
      kind: 'preflight' as const,
      driverApprovalId: null,
      summary: 'old request',
      status: 'pending' as const,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      resolvedAt: null,
    }
    store.insertPendingApproval(approval)

    const result = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(result.outcome).toBe('expired')
    expect(result.errorCode).toBe('APPROVAL_EXPIRED')
    expect(store.getPendingApproval(approval.id)?.status).toBe('expired')
    expect(store.getJob(job.id)?.status).toBe('cancelled')
    expect(store.getJob(job.id)?.errorCode).toBe('APPROVAL_EXPIRED')

    const status = await manager.getStatus('u1', 'en-US', job.id)
    expect(status.status).toBe('cancelled')
    expect(status.speechText).toBe(message('en-US', 'approvalExpired'))
    const resultAfter = await manager.getResult('u1', 'en-US', job.id)
    expect(resultAfter.status).toBe('cancelled')
    expect(resultAfter.speechText).toBe(message('en-US', 'approvalExpired'))
  })

  it('reports no pending approval when nothing is waiting', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager } = setup({ driver, pin: '1234' })
    const result = await manager.confirmPin({
      userId: 'u1',
      locale: 'es-ES',
      pin: '1234',
    })
    expect(result.outcome).toBe('no_pending_approval')
    expect(result.speechText).toBe(message('es-ES', 'noPendingApproval'))
  })
})

describe('Mid-run approval', () => {
  it('pauses on a driver permission request, returns needs_approval immediately and resumes with the PIN', async () => {
    let started = 0
    let approvalRequested = false
    let approved = false
    const driver = fakeDriver(async (_input, emit) => {
      started += 1
      if (started === 1) {
        // First (pre-flight approved) turn immediately asks for a second
        // permission, which must pause the job for a mid-run PIN.
        setTimeout(() => {
          approvalRequested = true
          emit({
            type: 'needs_approval',
            approvalId: 'driver-permission-1',
            summary: 'Edit src/app.ts',
          })
        }, 20)
        return {
          cancel: async () => undefined,
          respondApproval: async (approvalId, allowed) => {
            expect(approvalId).toBe('driver-permission-1')
            approved = allowed
            emit({ type: 'completed', rawText: 'Edited with approval.' })
          },
        }
      }
      emit({ type: 'completed', rawText: 'Edited without approval.' })
      return { cancel: async () => undefined }
    }, true)

    const { manager, store, config } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      syncBudgetMs: 1000,
    })
    // The driver only auto-approves the pre-flight turn; mid-run PINs are
    // required for this test.
    config.agents['claude']!.driverConfig = { requireMidRunPin: true }

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit the app',
    })
    expect(ask.outcome).toBe('needs_approval')

    const lastVerify = trackPinVerification()
    const preflightPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await lastVerify()
    await vi.advanceTimersByTimeAsync(20)
    const preflight = await preflightPromise
    expect(preflight.outcome).toBe('needs_approval')
    expect(approvalRequested).toBe(true)
    expect(preflight.approvalId).toBeDefined()
    expect(preflight.speechText).toContain('Claude Code')
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('needs_approval')

    const approvedResult = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(approved).toBe(true)
    expect(approvedResult.outcome).toBe('completed')
    expect(approvedResult.speechText).toBe('Edited with approval.')
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('completed')
  })

  it('fails closed with READ_ONLY_WRITE_DENIED in read-only mode', async () => {
    let cancelCalls = 0
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'p1',
          summary: 'Write file',
        })
      }, 10)
      return {
        cancel: async () => {
          cancelCalls += 1
        },
      }
    }, true)

    const { manager, store } = setup({ driver, securityMode: 'read-only' })
    const resultPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    await vi.advanceTimersByTimeAsync(10)
    const result = await resultPromise
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    expect(store.getJob(result.jobId ?? '')?.status).toBe('failed')
    expect(cancelCalls).toBeGreaterThan(0)
  })
})

describe('Admin approval resolution', () => {
  it('rejects a pre-flight approval and cancels the job', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    expect(ask.outcome).toBe('needs_approval')

    const result = await manager.resolveApprovalById(
      ask.approvalId ?? '',
      false,
    )
    expect(result.found).toBe(true)
    expect(result.resolved).toBe(true)
    expect(result.approval?.status).toBe('rejected')
    expect(result.job?.status).toBe('cancelled')
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'rejected',
    )

    const status = await manager.getStatus('u1', 'en-US')
    expect(status.speechText).toBe(message('en-US', 'approvalRejected'))
    const readResult = await manager.getResult('u1', 'en-US')
    expect(readResult.speechText).toBe(message('en-US', 'approvalRejected'))
  })

  it('refuses to approve an approval whose TTL has already elapsed', async () => {
    let starts = 0
    const driver = fakeDriver(async () => {
      starts += 1
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })

    const job = makeJob({ id: 'admin-expired-job' })
    store.insertJob(job)
    const approval = {
      id: 'admin-expired-approval',
      jobId: job.id,
      userId: 'u1',
      agentId: 'claude',
      workspaceId: null,
      kind: 'preflight' as const,
      driverApprovalId: null,
      summary: 'old request',
      status: 'pending' as const,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      resolvedAt: null,
    }
    store.insertPendingApproval(approval)

    const result = await manager.resolveApprovalById(approval.id, true)
    expect(result.found).toBe(true)
    expect(result.resolved).toBe(false)
    expect(result.approval?.status).toBe('expired')
    expect(result.job?.status).toBe('cancelled')
    expect(result.job?.errorCode).toBe('APPROVAL_EXPIRED')
    expect(starts).toBe(0)
    expect(store.listPendingApprovals({ status: 'pending' })).toHaveLength(0)
  })

  it('approves a pre-flight approval and starts the driver without a PIN', async () => {
    let starts = 0
    const driver = fakeDriver(async (_input, emit) => {
      starts += 1
      emit({ type: 'completed', rawText: 'Done via admin.' })
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    const result = await manager.resolveApprovalById(ask.approvalId ?? '', true)

    expect(result.found).toBe(true)
    expect(result.resolved).toBe(true)
    expect(result.approval?.status).toBe('approved')
    expect(starts).toBe(1)
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('completed')
  })

  it('returns found=false for an unknown approval', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager } = setup({ driver })
    expect(await manager.resolveApprovalById('missing', true)).toEqual({
      found: false,
      resolved: false,
    })
  })

  it('approves a mid-run permission through the Admin API', async () => {
    let approved = false
    let started = 0
    const driver = fakeDriver(async (_input, emit) => {
      started += 1
      if (started === 1) {
        setTimeout(() => {
          emit({
            type: 'needs_approval',
            approvalId: 'driver-permission-admin',
            summary: 'Edit files',
          })
        }, 20)
        return {
          cancel: async () => undefined,
          respondApproval: async (_id, allowed) => {
            approved = allowed
            emit({ type: 'completed', rawText: 'Admin approved.' })
          },
        }
      }
      return { cancel: async () => undefined }
    }, true)

    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      syncBudgetMs: 1000,
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'edit',
    })
    expect(ask.outcome).toBe('needs_approval')

    const lastVerify = trackPinVerification()
    const midrunPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    await lastVerify()
    await vi.advanceTimersByTimeAsync(20)
    const midrun = await midrunPromise
    expect(midrun.outcome).toBe('needs_approval')
    const approvalId = midrun.approvalId ?? ''

    const resolved = await manager.resolveApprovalById(approvalId, true)
    expect(resolved.found).toBe(true)
    expect(resolved.resolved).toBe(true)
    expect(approved).toBe(true)
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('completed')
  })
})

describe('Concurrent PIN confirmation safety', () => {
  it('starts the driver once when two valid confirmations race', async () => {
    let starts = 0
    const driver = fakeDriver(async (_input, emit) => {
      starts += 1
      emit({ type: 'completed', rawText: 'Noted.' })
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write once',
    })
    expect(ask.outcome).toBe('needs_approval')

    const gates = gatePinVerifications()
    const firstPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    const secondPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(gates).toHaveLength(1)
    gates[0]!.resolve(true)
    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(gates).toHaveLength(1)
    expect([first.outcome, second.outcome].sort()).toEqual([
      'completed',
      'no_pending_approval',
    ])
    expect(starts).toBe(1)
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'approved',
    )
    const granted = store
      .listAuditLogs(100)
      .filter((entry) => entry['action'] === 'approval_granted')
    expect(granted).toHaveLength(1)
  })

  it('caps concurrent wrong PIN attempts at maxPinAttempts', async () => {
    let starts = 0
    const driver = fakeDriver(async () => {
      starts += 1
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      maxPinAttempts: 3,
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    expect(ask.outcome).toBe('needs_approval')

    let active = 0
    let maxActive = 0
    const verify = vi
      .spyOn(PolicyEngine.prototype, 'verifyUserPin')
      .mockImplementation(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        await Promise.resolve()
        active -= 1
        return false
      })
    const requests = ['0000', '1111', '2222', '3333', '4444'].map((pin) =>
      manager.confirmPin({ userId: 'u1', locale: 'en-US', pin }),
    )
    const results = await Promise.all(requests)

    expect(maxActive).toBe(1)
    expect(verify).toHaveBeenCalledTimes(3)
    expect(results.map((result) => result.outcome)).toEqual([
      'invalid_pin',
      'invalid_pin',
      'locked_out',
      'locked_out',
      'locked_out',
    ])
    expect(results[0]?.remainingAttempts).toBe(2)
    expect(results[1]?.remainingAttempts).toBe(1)
    expect(results[2]?.remainingAttempts).toBe(0)
    expect(results[3]?.errorCode).toBe('PIN_LOCKED_OUT')
    expect(results[4]?.errorCode).toBe('PIN_LOCKED_OUT')
    expect(store.getPinAttemptState('u1').failedAttempts).toBe(3)
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'rejected',
    )
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('cancelled')
    expect(starts).toBe(0)
  })

  it('rejects a valid PIN that resolves after lockout is recorded', async () => {
    let starts = 0
    const driver = fakeDriver(async () => {
      starts += 1
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      maxPinAttempts: 3,
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    expect(ask.outcome).toBe('needs_approval')

    const gates = gatePinVerifications()
    const validPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(gates).toHaveLength(1)
    expect(store.recordPinFailure('u1', 3, 30000).lockedOut).toBe(false)
    expect(store.recordPinFailure('u1', 3, 30000).lockedOut).toBe(false)
    expect(store.recordPinFailure('u1', 3, 30000).lockedOut).toBe(true)

    gates[0]!.resolve(true)
    const validResult = await validPromise
    expect(validResult.outcome).toBe('locked_out')
    expect(validResult.errorCode).toBe('PIN_LOCKED_OUT')
    expect(starts).toBe(0)
    expect(store.getPinAttemptState('u1').failedAttempts).toBe(3)
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'rejected',
    )
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('cancelled')
  })

  it('serializes verification per user while allowing different users concurrently', async () => {
    let starts = 0
    const driver = fakeDriver(async (_input, emit) => {
      starts += 1
      emit({ type: 'completed', rawText: 'Done.' })
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const firstAsk = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write one',
    })
    const secondAsk = await manager.ask({
      userId: 'u2',
      locale: 'en-US',
      query: 'write two',
    })
    expect(firstAsk.outcome).toBe('needs_approval')
    expect(secondAsk.outcome).toBe('needs_approval')

    const gates = gatePinVerifications()
    const firstPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    const secondPromise = manager.confirmPin({
      userId: 'u2',
      locale: 'en-US',
      pin: '1234',
    })
    expect(gates).toHaveLength(2)
    gates[0]!.resolve(true)
    gates[1]!.resolve(true)
    const results = await Promise.all([firstPromise, secondPromise])

    expect(results.map((result) => result.outcome)).toEqual([
      'completed',
      'completed',
    ])
    expect(starts).toBe(2)
    expect(store.getPendingApproval(firstAsk.approvalId ?? '')?.status).toBe(
      'approved',
    )
    expect(store.getPendingApproval(secondAsk.approvalId ?? '')?.status).toBe(
      'approved',
    )
  })

  it('releases the per-user lock when verification rejects', async () => {
    const driver = fakeDriver(async () => ({ cancel: async () => undefined }))
    const { manager } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    await manager.ask({ userId: 'u1', locale: 'en-US', query: 'write' })
    const verify = vi
      .spyOn(PolicyEngine.prototype, 'verifyUserPin')
      .mockRejectedValueOnce(new Error('crypto unavailable'))
      .mockResolvedValue(false)

    await expect(
      manager.confirmPin({ userId: 'u1', locale: 'en-US', pin: '1234' }),
    ).rejects.toThrow('crypto unavailable')
    const next = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '0000',
    })
    expect(next.outcome).toBe('invalid_pin')
    expect(verify).toHaveBeenCalledTimes(2)
  })

  it('rejects a valid PIN that resolves after admin rejection', async () => {
    let starts = 0
    const driver = fakeDriver(async () => {
      starts += 1
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    expect(ask.outcome).toBe('needs_approval')
    store.recordPinFailure('u1', 3, 30000)

    const gates = gatePinVerifications()
    const validPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(gates).toHaveLength(1)
    const rejected = await manager.resolveApprovalById(
      ask.approvalId ?? '',
      false,
    )
    expect(rejected.resolved).toBe(true)
    gates[0]!.resolve(true)
    const result = await validPromise

    expect(result.outcome).toBe('no_pending_approval')
    expect(starts).toBe(0)
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'rejected',
    )
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('cancelled')
    expect(store.getPinAttemptState('u1').failedAttempts).toBe(1)
  })

  it('rejects a valid PIN that resolves after the approval expires', async () => {
    let starts = 0
    const driver = fakeDriver(async () => {
      starts += 1
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
      approvalTtlMs: 30000,
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write',
    })
    expect(ask.outcome).toBe('needs_approval')
    store.recordPinFailure('u1', 3, 30000)

    const gates = gatePinVerifications()
    const validPromise = manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(gates).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_001)
    gates[0]!.resolve(true)
    const result = await validPromise

    expect(result.outcome).toBe('expired')
    expect(result.errorCode).toBe('APPROVAL_EXPIRED')
    expect(starts).toBe(0)
    expect(store.getPendingApproval(ask.approvalId ?? '')?.status).toBe(
      'expired',
    )
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('cancelled')
    expect(store.getJob(ask.jobId ?? '')?.errorCode).toBe('APPROVAL_EXPIRED')
    expect(store.getPinAttemptState('u1').failedAttempts).toBe(1)
  })
})

describe('Driver config errors', () => {
  it('fails the job instead of leaving an orphan when getDriver throws', async () => {
    const registry: DriverRegistryPort = {
      getDriver() {
        throw new Error(
          'Invalid generic-cli driverConfig: argsTemplate is required',
        )
      },
    }
    const { manager, store } = setup({
      driver: fakeDriver(async () => ({ cancel: async () => undefined })),
      registry,
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'run with a broken config',
    })
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('DRIVER_CONFIG_INVALID')
    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('failed')
    expect(job?.errorCode).toBe('DRIVER_CONFIG_INVALID')
    expect(job?.completedAt).not.toBeNull()
  })

  it('fails a pre-flight approval when getDriver throws during confirmation', async () => {
    const registry: DriverRegistryPort = {
      getDriver() {
        throw new Error(
          'Invalid generic-cli driverConfig: argsTemplate is required',
        )
      },
    }
    const { manager, store } = setup({
      driver: fakeDriver(async () => ({ cancel: async () => undefined })),
      registry,
      pin: '1234',
      securityMode: 'confirm-write',
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write it',
    })
    expect(ask.outcome).toBe('needs_approval')

    const confirmation = await manager.confirmPin({
      userId: 'u1',
      locale: 'en-US',
      pin: '1234',
    })
    expect(confirmation.outcome).toBe('error')
    expect(confirmation.errorCode).toBe('DRIVER_CONFIG_INVALID')
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('failed')
    expect(store.getJob(ask.jobId ?? '')?.errorCode).toBe(
      'DRIVER_CONFIG_INVALID',
    )
  })
})

describe('Live progress narration', () => {
  it('nodes progress to localized tool speech and reports the step count', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({ type: 'progress', summary: 'Running tests', toolName: 'bash' })
      }, 20)
      setTimeout(() => {
        emit({
          type: 'progress',
          summary: 'Reading app.ts',
          toolName: 'read_file',
        })
      }, 40)
      setTimeout(() => {
        emit({ type: 'completed', rawText: 'All good.' })
      }, 1400)
      return { cancel: async () => undefined }
    })
    const { manager, store } = setup({ driver, syncBudgetMs: 1000 })

    const progressInfos: string[] = []
    const askPromise = manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'check the tests',
      onProgress: (info) => progressInfos.push(info.speechText),
    })
    await vi.advanceTimersByTimeAsync(1000)
    const ask = await askPromise
    expect(ask.outcome).toBe('pending')
    expect(store.getJob(ask.jobId ?? '')?.toolCallCount).toBe(2)

    const status = await manager.getStatus('u1', 'en-US')
    expect(status.status).toBe('running')
    expect(status.speechText).toContain('reading project files')
    expect(status.speechText).toContain('2 steps so far')

    expect(progressInfos[0]).toBe('Asking Claude Code, one moment.')
    expect(progressInfos[1]).toBe('Claude Code is running a terminal command')

    await vi.advanceTimersByTimeAsync(400)
    expect(store.getJob(ask.jobId ?? '')?.status).toBe('completed')
  })

  it('speaks a localized approval request from StatusIntent', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      setTimeout(() => {
        emit({
          type: 'needs_approval',
          approvalId: 'p1',
          summary: 'Write file',
        })
      }, 10)
      return { cancel: async () => undefined }
    }, true)
    const { manager } = setup({
      driver,
      pin: '1234',
      securityMode: 'confirm-write',
    })
    const ask = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'escribe',
    })
    expect(ask.outcome).toBe('needs_approval')

    const status = await manager.getStatus('u1', 'es-ES')
    expect(status.status).toBe('needs_approval')
    expect(status.speechText).toBe(
      message('es-ES', 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
  })
})

describe('Ask onProgress callback', () => {
  it('does not let a throwing callback break the turn', async () => {
    const driver = fakeDriver(async (_input, emit) => {
      emit({ type: 'progress', summary: 'Running', toolName: 'bash' })
      emit({ type: 'completed', rawText: 'ok' })
      return { cancel: async () => undefined }
    })
    const { manager } = setup({ driver })
    const input: AskBridgeInput = {
      userId: 'u1',
      locale: 'en-US',
      query: 'hello',
      onProgress: () => {
        throw new Error('progressive boom')
      },
    }
    const result = await manager.ask(input)
    expect(result.outcome).toBe('completed')
  })
})
