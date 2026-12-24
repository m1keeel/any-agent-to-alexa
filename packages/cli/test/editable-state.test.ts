import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SYNTHETIC_APP_ID,
  SYNTHETIC_USER_ID,
  isEditableState,
  loadEditableState,
} from '../src/config/editable-state.js'
import {
  makeSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import { runConfigShow } from '../src/commands/config.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import { runEditableMutation } from '../src/commands/common.js'
import { createCommandContext } from '../src/commands/common.js'
import { cloneRecord, type JsonRecord } from '../src/setup/planner.js'
import { captureIo, readConfig, tempDir, writeCliConfig } from './helpers.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function minimalDraft(dir: string): JsonRecord {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 3456 },
    localApi: { enabled: true, host: '127.0.0.1', port: 3457 },
    alexa: {
      defaultLocale: 'en-US',
      enabledLocales: ['en-US'],
      invocationNames: {},
    },
    storage: { dbPath: join(dir, 'bridge.db') },
    defaults: { securityMode: 'read-only', jobTimeoutMs: 300000 },
    agents: {
      'generic-cli': {
        driver: 'generic-cli',
        displayName: 'Generic CLI',
        aliases: ['generic'],
        enabled: true,
        driverConfig: {
          command: process.execPath,
          argsTemplate: ['-e', 'console.log(process.argv[1])', '{{prompt}}'],
        },
      },
    },
    workspaces: {},
  }
}

function writeSetup(
  dir: string,
  draft: JsonRecord,
  options: { applicationId?: string; allowedUserIds?: string[] } = {},
): void {
  writeFileSync(
    join(dir, 'setup.json'),
    serializeSetupState(
      makeSetupState({
        stage: 'local_ready',
        draft,
        ...(options.applicationId !== undefined
          ? { applicationId: options.applicationId }
          : {}),
        allowedUserIds: options.allowedUserIds ?? [],
      }),
    ),
  )
}

describe('loadEditableState', () => {
  it('loads config.json in config mode', () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const context = createCommandContext({
      configPath,
      json: true,
      io: captureIo().io,
      interactive: false,
    })
    const state = loadEditableState(context)
    expect(isEditableState(state)).toBe(true)
    if (!isEditableState(state)) {
      return
    }
    expect(state.mode).toBe('config')
    if (state.mode === 'config') {
      expect(state.config.alexa.applicationId).toBe('amzn1.ask.skill.test')
      expect(state.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('loads setup.json in setup mode with synthetic identity only in memory', () => {
    const dir = tempDir()
    const draft = minimalDraft(dir)
    writeSetup(dir, draft)
    const context = createCommandContext({
      configPath: join(dir, 'config.json'),
      io: captureIo().io,
      interactive: false,
    })
    const state = loadEditableState(context)
    expect(isEditableState(state)).toBe(true)
    if (!isEditableState(state) || state.mode !== 'setup') {
      return
    }
    expect(state.applicationId).toBeUndefined()
    expect(state.allowedUserIds).toEqual([])
    expect(state.config.alexa.applicationId).toBe(SYNTHETIC_APP_ID)
    expect(state.config.alexa.allowedUserIds).toEqual([SYNTHETIC_USER_ID])
    expect(state.raw).toEqual(draft)
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).not.toContain(
      SYNTHETIC_APP_ID,
    )
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).not.toContain(
      SYNTHETIC_USER_ID,
    )
  })

  it('fails closed when config.json is invalid and never falls back to setup.json', () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, '{not json')
    writeSetup(dir, minimalDraft(dir))
    const context = createCommandContext({
      configPath,
      io: captureIo().io,
      interactive: false,
    })
    const state = loadEditableState(context)
    expect(isEditableState(state)).toBe(false)
    if (!isEditableState(state)) {
      expect(state.error?.code).toBe('CONFIG_INVALID_JSON')
    }

    const validSetupDir = tempDir()
    const invalidConfig = writeCliConfig(validSetupDir)
    writeFileSync(
      invalidConfig,
      `${JSON.stringify({ ...readConfig(invalidConfig), alexa: {} }, null, 2)}\n`,
    )
    writeSetup(validSetupDir, minimalDraft(validSetupDir))
    const invalidState = loadEditableState(
      createCommandContext({
        configPath: invalidConfig,
        io: captureIo().io,
        interactive: false,
      }),
    )
    expect(isEditableState(invalidState)).toBe(false)
    if (!isEditableState(invalidState)) {
      expect(invalidState.error?.code).toBe('CONFIG_VALIDATION_FAILED')
    }
  })

  it('returns CONFIG_OR_SETUP_REQUIRED when neither file exists', () => {
    const dir = tempDir()
    const state = loadEditableState(
      createCommandContext({
        configPath: join(dir, 'config.json'),
        io: captureIo().io,
        interactive: false,
      }),
    )
    expect(isEditableState(state)).toBe(false)
    if (!isEditableState(state)) {
      expect(state.error).toEqual({
        code: 'CONFIG_OR_SETUP_REQUIRED',
        message:
          "No config.json or setup.json was found. Run 'aata setup init' or 'aata setup' first.",
      })
    }
  })

  it('never writes synthetic sentinels to setup.json or config show output', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const initCapture = captureIo()
    const initCode = await runSetupInit({
      configPath,
      agent: ['generic-cli'],
      locale: ['en-US'],
      yes: true,
      json: true,
      io: initCapture.io,
      interactive: false,
    })
    expect(initCode).toBe(0)

    const setupText = readFileSync(join(dir, 'setup.json'), 'utf8')
    expect(setupText).not.toContain(SYNTHETIC_APP_ID)
    expect(setupText).not.toContain(SYNTHETIC_USER_ID)

    const showCapture = captureIo()
    const showCode = await runConfigShow({
      configPath,
      json: true,
      io: showCapture.io,
      interactive: false,
    })
    expect(showCode).toBe(0)
    const jsonText = showCapture.out.join('\n')
    expect(jsonText).not.toContain(SYNTHETIC_APP_ID)
    expect(jsonText).not.toContain(SYNTHETIC_USER_ID)
    const payload = parseJson(showCapture.out) as {
      data: {
        mode: string
        alexa: { applicationId: unknown; allowedUserIds: unknown }
      }
    }
    expect(payload.data.mode).toBe('setup')
    expect(payload.data.alexa.applicationId).toBeNull()
    expect(payload.data.alexa.allowedUserIds).toEqual([])
  })

  it('validates setup.json mutations through the full BridgeConfigSchema', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    const capture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const context = createCommandContext({
      configPath,
      json: true,
      io: captureIo().io,
      interactive: false,
    })
    const state = loadEditableState(context)
    expect(isEditableState(state)).toBe(true)
    if (!isEditableState(state)) {
      return
    }
    const before = readFileSync(join(dir, 'setup.json'), 'utf8')
    const candidate = cloneRecord(state.raw)
    const outbound = (candidate['outbound'] as JsonRecord | undefined) ?? {}
    outbound['alexa'] = {
      enabled: true,
      provider: 'alexacli',
      mode: 'speak',
    }
    candidate['outbound'] = outbound
    const mutationCapture = captureIo()
    const code = await runEditableMutation({
      ctx: { ...context, io: mutationCapture.io },
      target: state,
      candidateRaw: candidate,
      planLines: ['test mutation'],
      requireConfirmation: false,
    })
    expect(code).toBe(1)
    const payload = parseJson(mutationCapture.out) as {
      error: { code: string }
    }
    expect(payload.error.code).toBe('CONFIG_VALIDATION_FAILED')
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).toBe(before)

    const invalidDriver = cloneRecord(state.raw)
    const agents = invalidDriver['agents'] as Record<
      string,
      Record<string, unknown>
    >
    agents['generic-cli']!['driverConfig'] = {}
    const driverCapture = captureIo()
    const driverCode = await runEditableMutation({
      ctx: { ...context, io: driverCapture.io },
      target: state,
      candidateRaw: invalidDriver,
      planLines: ['invalid driver mutation'],
      requireConfirmation: false,
    })
    expect(driverCode).toBe(1)
    expect(parseJson(driverCapture.out)).toMatchObject({
      error: { code: 'SETUP_AGENT_INVALID' },
    })
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).toBe(before)
  })
})
