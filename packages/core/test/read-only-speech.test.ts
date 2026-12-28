import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentWorkspaceResolver,
  JobManager,
  SqliteStore,
  type AgentDriver,
  type JobRecord,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
  type SecurityMode,
} from '../src/index.js'
import { makeConfig } from './helpers.js'

const managers: JobManager[] = []
const stores: SqliteStore[] = []

const GENERIC_ES =
  'El agente intentó modificar archivos, lo cual está bloqueado en modo de solo lectura.'
const GENERIC_EN =
  'The agent tried to modify files, which is blocked in read-only mode.'

function workspace(
  path: string,
  displayName: string,
  aliases: string[] = [],
  overrides: Record<string, SecurityMode> = {},
): Record<string, unknown> {
  return {
    path,
    displayName,
    aliases,
    securityModeOverrides: overrides,
  }
}

function handle(): RunHandle {
  return { cancel: async () => undefined }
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

/** Read-only mode + a write request => JobManager fails closed. */
function readOnlyDeniedDriver(): AgentDriver {
  return fakeDriver(async (_input, emit) => {
    setTimeout(() => {
      emit({ type: 'needs_approval', approvalId: 'a1', summary: 'write file' })
    }, 10)
    return handle()
  })
}

function failingDriver(code: string): AgentDriver {
  return fakeDriver(async (_input, emit) => {
    setTimeout(() => {
      emit({ type: 'error', code, message: 'boom', recoverable: false })
    }, 10)
    return handle()
  })
}

function setup(
  options: {
    driver?: AgentDriver
    workspaces?: Record<string, unknown>
    withWorkspace?: boolean
  } = {},
): { manager: JobManager; store: SqliteStore } {
  const driver = options.driver ?? readOnlyDeniedDriver()
  const config = makeConfig((input) => {
    ;(input['alexa'] as Record<string, unknown>)['syncBudgetMs'] = 3000
    input['defaults'] = {
      agentId: 'claude',
      ...(options.withWorkspace === false ? {} : { workspaceId: 'lab' }),
      securityMode: 'read-only',
      jobTimeoutMs: 5000,
    }
    input['agents'] = {
      claude: {
        driver: 'generic-cli',
        displayName: 'Claude Code',
        aliases: ['claude'],
        enabled: true,
        securityMode: 'read-only',
        driverConfig: {},
      },
    }
    input['workspaces'] = options.workspaces ?? {
      lab: workspace('/srv/lab', 'Lab', ['lab']),
    }
  })
  const store = new SqliteStore(':memory:')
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

function insertFailedJob(
  store: SqliteStore,
  overrides: Partial<JobRecord> = {},
): JobRecord {
  const now = new Date().toISOString()
  const job: JobRecord = {
    id: `job-${Math.random().toString(36).slice(2)}`,
    userId: 'u1',
    agentId: 'claude',
    workspaceId: 'lab',
    externalSessionId: null,
    deviceId: null,
    locale: null,
    prompt: 'write a file',
    securityMode: 'read-only',
    status: 'failed',
    progressSummary: null,
    lastToolName: null,
    toolCallCount: 0,
    rawResult: null,
    spokenResult: null,
    errorCode: 'READ_ONLY_WRITE_DENIED',
    errorMessage: 'Write approval denied: write file',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  }
  store.insertJob(job)
  return job
}

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.shutdown()
  }
  for (const store of stores.splice(0)) {
    store.close()
  }
})

describe('read-only denial speech', () => {
  it('speaks the workspace and the Spanish suggestion for a writable alternative', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'write a file',
    })

    const expected =
      'El agente intentó modificar archivos en Lab, que está en solo lectura. Di: cambia al proyecto dev, para trabajar con permisos de escritura.'
    expect(result.outcome).toBe('error')
    expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    expect(result.speechText).toBe(expected)
    expect(result.speechText).toContain('cambia al proyecto dev')
    expect(result.speechText).not.toContain('/srv/lab')
    expect(result.speechText).not.toContain('/srv/dev')

    const job = store.getJob(result.jobId ?? '')
    expect(job?.status).toBe('failed')
    expect(job?.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    expect(job?.workspaceId).toBe('lab')
  })

  it('speaks the English suggestion for the equivalent failure', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })

    expect(result.speechText).toBe(
      'The agent tried to modify files in Lab, which is read-only. Say: switch to project dev, to work with write permissions.',
    )
    expect(result.speechText).toContain('switch to project dev')
  })

  it('speaks only the workspace notice when no writable alternative exists', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'write a file',
    })

    expect(result.errorCode).toBe('READ_ONLY_WRITE_DENIED')
    expect(result.speechText).toBe(
      'El agente intentó modificar archivos en Lab, que está en solo lectura. Cambia el modo de seguridad de este proyecto o usa otro proyecto con escritura.',
    )
    expect(result.speechText).not.toContain('cambia al proyecto')
  })

  it('ranks confirm-write above auto when both alternatives exist', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        autoFirst: workspace('/srv/auto', 'Auto', ['auto'], { claude: 'auto' }),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'write a file',
    })

    expect(result.speechText).toContain('cambia al proyecto dev,')
    expect(result.speechText).not.toContain('cambia al proyecto auto,')
  })

  it('never suggests the current workspace or read-only alternatives', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        docs: workspace('/srv/docs', 'Docs', ['docs'], { claude: 'read-only' }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })

    expect(result.speechText).toBe(
      'The agent tried to modify files in Lab, which is read-only. Change the security mode of this project or use another project with write permissions.',
    )
    expect(result.speechText).not.toContain('switch to project')
    expect(result.speechText).not.toContain('Docs')
  })

  it('never speaks the configured filesystem paths', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/private/workspaces/lab-dir', 'Lab', ['lab']),
        dev: workspace('/private/workspaces/dev-dir', 'Development', ['dev'], {
          claude: 'auto',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })

    expect(result.speechText).not.toContain('/private/workspaces')
    expect(result.speechText).not.toContain('lab-dir')
    expect(result.speechText).not.toContain('dev-dir')
    expect(result.speechText).toContain('switch to project dev')
  })

  it('keeps the generic denial when the job has no workspace context', async () => {
    const { manager, store } = setup({ withWorkspace: false })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })

    expect(result.speechText).toBe(GENERIC_EN)
    const job = store.getJob(result.jobId ?? '')
    expect(job?.workspaceId).toBeNull()

    const status = await manager.getStatus('u1', 'en-US', result.jobId)
    expect(status.speechText).toBe(GENERIC_EN)
  })

  it('uses the generic fallback when the persisted workspace no longer exists', async () => {
    const { manager, store } = setup()
    const job = insertFailedJob(store, { workspaceId: 'removed' })

    const status = await manager.getStatus('u1', 'es-ES', job.id)
    expect(status.speechText).toBe(GENERIC_ES)
    expect(status.speechText).not.toContain('cambia al proyecto')

    const result = await manager.getResult('u1', 'es-ES', job.id)
    expect(result.speechText).toBe(GENERIC_ES)
  })

  it('uses the first non-empty alias of the suggested workspace', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        deploy: workspace(
          '/srv/deploy',
          'Deploy Workspace',
          ['', '  deploy  ', 'prod'],
          {
            claude: 'confirm-write',
          },
        ),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'write a file',
    })

    expect(result.speechText).toContain('cambia al proyecto deploy,')
    expect(result.speechText).not.toContain('cambia al proyecto prod,')
  })

  it('falls back to the display name when the suggestion has no alias', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        alt: workspace('/srv/alt', 'Alt Workspace', [], {
          claude: 'confirm-write',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'en-US',
      query: 'write a file',
    })

    expect(result.speechText).toContain('switch to project Alt Workspace,')
  })

  it('returns the same workspace-aware speech from ask, getStatus and getResult', async () => {
    const { manager } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    const ask = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'write a file',
    })
    // The failed job's own workspace drives the speech, not the active context.
    await manager.switchContext({
      userId: 'u1',
      locale: 'es-ES',
      workspaceHint: 'dev',
    })
    const status = await manager.getStatus('u1', 'es-ES', ask.jobId)
    const result = await manager.getResult('u1', 'es-ES', ask.jobId)

    expect(ask.speechText).toContain('cambia al proyecto dev')
    expect(status.speechText).toBe(ask.speechText)
    expect(result.speechText).toBe(ask.speechText)
  })

  it('leaves unrelated failure speech unchanged', async () => {
    const { manager } = setup({
      driver: failingDriver('JOB_TIMEOUT'),
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    const result = await manager.ask({
      userId: 'u1',
      locale: 'es-ES',
      query: 'slow task',
    })

    expect(result.errorCode).toBe('JOB_TIMEOUT')
    expect(result.speechText).toBe('La tarea tardó demasiado y la he detenido.')
    expect(result.speechText).not.toContain('Lab')
    expect(result.speechText).not.toContain('cambia al proyecto')

    const status = await manager.getStatus('u1', 'es-ES', result.jobId)
    expect(status.speechText).toBe(result.speechText)
  })

  it('classifies blocked shell commands without leaking raw commands or paths', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })
    const job = insertFailedJob(store, {
      errorMessage:
        'Write approval denied: shell /private/secret/script.sh --token=abc',
      lastToolName: 'shell',
    })

    const es = await manager.getStatus('u1', 'es-ES', job.id)
    expect(es.speechText).toBe(
      'El agente intentó ejecutar un comando en Lab, que está en solo lectura. Di: cambia al proyecto dev, para trabajar con permisos de escritura.',
    )
    expect(es.speechText).not.toContain('/private')
    expect(es.speechText).not.toContain('script.sh')
    expect(es.speechText).not.toContain('--token')
    expect(es.speechText).not.toContain('shell')

    const en = await manager.getStatus('u1', 'en-US', job.id)
    expect(en.speechText).toBe(
      'The agent tried to run a command in Lab, which is read-only. Say: switch to project dev, to work with write permissions.',
    )
  })

  it('uses the security-mode guidance when no writable workspace exists', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
      },
    })
    const job = insertFailedJob(store, {
      errorMessage: 'Write approval denied: run command',
      lastToolName: 'bash',
    })

    const es = await manager.getStatus('u1', 'es-ES', job.id)
    expect(es.speechText).toBe(
      'El agente intentó ejecutar un comando en Lab, que está en solo lectura. Cambia el modo de seguridad de este proyecto o usa otro proyecto con escritura.',
    )
    const en = await manager.getStatus('u1', 'en-US', job.id)
    expect(en.speechText).toBe(
      'The agent tried to run a command in Lab, which is read-only. Change the security mode of this project or use another project with write permissions.',
    )
  })

  it('classifies file edits without leaking filenames', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
      },
    })
    const job = insertFailedJob(store, {
      errorMessage: 'Write approval denied: edit /srv/lab/secret-plan.txt',
      lastToolName: 'edit',
    })

    const en = await manager.getStatus('u1', 'en-US', job.id)
    expect(en.speechText).toBe(
      'The agent tried to modify files in Lab, which is read-only. Change the security mode of this project or use another project with write permissions.',
    )
    expect(en.speechText).not.toContain('secret-plan')
    expect(en.speechText).not.toContain('/srv/lab')
  })

  it('falls back to generic wording when the blocked action is unclear', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'auto',
        }),
      },
    })
    const job = insertFailedJob(store, {
      errorMessage: 'Write approval denied: action',
      lastToolName: null,
    })

    const es = await manager.getStatus('u1', 'es-ES', job.id)
    expect(es.speechText).toBe(
      'El agente intentó realizar una acción de escritura en Lab, que está en solo lectura. Di: cambia al proyecto dev, para trabajar con permisos de escritura.',
    )
    const en = await manager.getStatus('u1', 'en-US', job.id)
    expect(en.speechText).toBe(
      'The agent tried to perform a write action in Lab, which is read-only. Say: switch to project dev, to work with write permissions.',
    )
  })

  it('classifies file edits as file when paths contain command words', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    for (const [lastToolName, errorMessage, leaked] of [
      ['edit', 'Write approval denied: edit src/process.ts', 'process'],
      ['write', 'Write approval denied: write src/git.ts', 'git'],
      ['edit', 'Write approval denied: edit src/node.ts', 'node'],
      ['edit', 'Write approval denied: edit src/find.ts', 'find'],
      ['edit', 'Write approval denied: edit src/shell.ts', 'shell'],
      ['edit', 'Write approval denied: edit src/cat.ts', 'cat'],
      ['edit', 'Write approval denied: edit src/head.ts', 'head'],
      ['edit', 'Write approval denied: edit src/tail.ts', 'tail'],
      ['edit', 'Write approval denied: edit src/command.ts', 'command'],
      ['edit', 'Write approval denied: edit src/rm.ts', 'rm'],
      ['edit', 'Write approval denied: edit src/mv.ts', 'mv'],
      ['edit', 'Write approval denied: edit src/cp.ts', 'cp'],
    ] as const) {
      const job = insertFailedJob(store, { errorMessage, lastToolName })
      const en = await manager.getStatus('u1', 'en-US', job.id)
      expect(en.speechText).toContain('modify files')
      expect(en.speechText).not.toContain('run a command')
      expect(en.speechText).not.toContain('src/')
      expect(en.speechText).not.toMatch(new RegExp(`\\b${leaked}\\b`, 'i'))

      const es = await manager.getStatus('u1', 'es-ES', job.id)
      expect(es.speechText).toContain('modificar archivos')
      expect(es.speechText).not.toContain('ejecutar un comando')
    }

    const messageOnly = insertFailedJob(store, {
      errorMessage: 'Write approval denied: edit src/process.ts',
      lastToolName: null,
    })
    const messageOnlyStatus = await manager.getStatus(
      'u1',
      'en-US',
      messageOnly.id,
    )
    expect(messageOnlyStatus.speechText).toContain('modify files')
    expect(messageOnlyStatus.speechText).not.toContain('run a command')
    expect(messageOnlyStatus.speechText).not.toContain('process')
  })

  it('prioritizes explicit file edits in errorMessage over a stale lastToolName', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
        dev: workspace('/srv/dev', 'Development', ['dev'], {
          claude: 'confirm-write',
        }),
      },
    })

    for (const [errorMessage, leaked] of [
      ['Write approval denied: write_file', 'write_file'],
      ['Write approval denied: edit src/process.ts', 'process.ts'],
    ] as const) {
      const job = insertFailedJob(store, {
        lastToolName: 'execute',
        errorMessage,
      })

      const en = await manager.getStatus('u1', 'en-US', job.id)
      expect(en.speechText).toBe(
        'The agent tried to modify files in Lab, which is read-only. Say: switch to project dev, to work with write permissions.',
      )
      expect(en.speechText).not.toContain('run a command')
      expect(en.speechText).not.toContain(leaked)

      const es = await manager.getStatus('u1', 'es-ES', job.id)
      expect(es.speechText).toBe(
        'El agente intentó modificar archivos en Lab, que está en solo lectura. Di: cambia al proyecto dev, para trabajar con permisos de escritura.',
      )
      expect(es.speechText).not.toContain('ejecutar un comando')
    }
  })

  it('classifies blocked actions from lastToolName and inside and outside workspaces', async () => {
    const { manager, store } = setup({
      workspaces: {
        lab: workspace('/srv/lab', 'Lab', ['lab']),
      },
    })
    const shellJob = insertFailedJob(store, {
      errorMessage: null,
      lastToolName: 'shell',
      workspaceId: null,
    })
    expect(
      (await manager.getStatus('u1', 'en-US', shellJob.id)).speechText,
    ).toBe(
      'The agent tried to run a command, which is blocked in read-only mode.',
    )

    const fileJob = insertFailedJob(store, {
      errorMessage: null,
      lastToolName: 'write',
      workspaceId: null,
    })
    expect(
      (await manager.getStatus('u1', 'es-ES', fileJob.id)).speechText,
    ).toBe(
      'El agente intentó modificar archivos, lo cual está bloqueado en modo de solo lectura.',
    )

    const genericJob = insertFailedJob(store, {
      errorMessage: null,
      lastToolName: null,
      workspaceId: null,
    })
    expect(
      (await manager.getStatus('u1', 'en-US', genericJob.id)).speechText,
    ).toBe(
      'The agent tried to perform a write action, which is blocked in read-only mode.',
    )
  })
})
