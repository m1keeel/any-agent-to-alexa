import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  runAgentsAdd,
  runAgentsConfigure,
  runAgentsDefault,
  runAgentsList,
  runAgentsRemove,
} from '../src/commands/agents.js'
import { runConfigShow } from '../src/commands/config.js'
import {
  runInvocationReset,
  runInvocationSet,
  runInvocationShow,
} from '../src/commands/invocation.js'
import {
  runLocalesDefault,
  runLocalesDisable,
  runLocalesEnable,
} from '../src/commands/locales.js'
import {
  runSecurityMode,
  runSecurityPin,
  runSecurityShow,
} from '../src/commands/security.js'
import { runSetup } from '../src/commands/setup.js'
import { runSetupInit } from '../src/commands/setup-init.js'
import { runSkillConfigure } from '../src/commands/skill.js'
import {
  runWorkspacesAdd,
  runWorkspacesConfigure,
  runWorkspacesDefault,
  runWorkspacesList,
  runWorkspacesRemove,
} from '../src/commands/workspaces.js'
import { loadSetupState } from '../src/config/setup-state.js'
import { captureIo, readConfig, tempDir, writeCliConfig } from './helpers.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

describe('dual-mode management commands on setup.json', () => {
  it('customizes a draft with typed commands, regenerates skill-package, and finalizes with --resume', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')

    const initCapture = captureIo()
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: initCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(existsSync(join(dir, 'setup.json'))).toBe(true)
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(true)

    const agentsAddCapture = captureIo()
    expect(
      await runAgentsAdd({
        configPath,
        driver: 'codex',
        yes: true,
        json: true,
        io: agentsAddCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const agentsConfigureCapture = captureIo()
    expect(
      await runAgentsConfigure('codex', {
        configPath,
        displayName: 'Codex CLI',
        alias: ['codex', 'cx'],
        yes: true,
        json: true,
        io: agentsConfigureCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const agentsListCapture = captureIo()
    expect(
      await runAgentsList({
        configPath,
        json: true,
        io: agentsListCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const agentsDefaultCapture = captureIo()
    expect(
      await runAgentsDefault('codex', {
        configPath,
        yes: true,
        json: true,
        io: agentsDefaultCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const workspaceAddCapture = captureIo()
    expect(
      await runWorkspacesAdd('repo', {
        configPath,
        path: dir,
        displayName: 'Repo',
        alias: ['repo'],
        yes: true,
        json: true,
        io: workspaceAddCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const workspaceConfigureCapture = captureIo()
    expect(
      await runWorkspacesConfigure('repo', {
        configPath,
        path: dir,
        displayName: 'Repo Updated',
        alias: ['repo', 'project'],
        yes: true,
        json: true,
        io: workspaceConfigureCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const workspacesListCapture = captureIo()
    expect(
      await runWorkspacesList({
        configPath,
        json: true,
        io: workspacesListCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const localeEnableCapture = captureIo()
    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: localeEnableCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'es-ES.json'),
      ),
    ).toBe(true)

    const localeDefaultCapture = captureIo()
    expect(
      await runLocalesDefault('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: localeDefaultCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const invocationSetCapture = captureIo()
    expect(
      await runInvocationSet(['mi', 'agente', 'pro'], {
        configPath,
        locale: 'es-ES',
        yes: true,
        json: true,
        io: invocationSetCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const invocationShowCapture = captureIo()
    expect(
      await runInvocationShow({
        configPath,
        json: true,
        io: invocationShowCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const invocationShow = parseJson(invocationShowCapture.out) as {
      data: Array<{ locale: string; invocationName: string }>
    }
    expect(
      invocationShow.data.find((row) => row.locale === 'es-ES')?.invocationName,
    ).toBe('mi agente pro')
    const esModel = readFileSync(
      join(dir, 'skill-package', 'interactionModels', 'custom', 'es-ES.json'),
      'utf8',
    )
    expect(esModel).toContain('mi agente pro')

    const securityModeCapture = captureIo()
    expect(
      await runSecurityMode({
        configPath,
        agent: 'generic-cli',
        mode: 'confirm-write',
        pin: '1234',
        yes: true,
        json: true,
        io: securityModeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const securityPinCapture = captureIo()
    expect(
      await runSecurityPin({
        configPath,
        pin: '4321',
        yes: true,
        json: true,
        io: securityPinCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const securityShowCapture = captureIo()
    expect(
      await runSecurityShow({
        configPath,
        json: true,
        io: securityShowCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const securityRows = parseJson(securityShowCapture.out) as {
      data: Array<{ agentId: string; workspaceId: string | null; mode: string }>
    }
    expect(securityRows.data).toContainEqual(
      expect.objectContaining({
        agentId: 'generic-cli',
        workspaceId: null,
        mode: 'confirm-write',
      }),
    )

    const showCapture = captureIo()
    expect(
      await runConfigShow({
        configPath,
        json: true,
        io: showCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const showPayload = parseJson(showCapture.out) as {
      data: {
        mode: string
        alexa: { applicationId: unknown; allowedUserIds: unknown }
        security: { pinHash: unknown }
      }
    }
    expect(showPayload.data.mode).toBe('setup')
    expect(showPayload.data.alexa.applicationId).toBeNull()
    expect(showPayload.data.alexa.allowedUserIds).toEqual([])
    expect(showPayload.data.security.pinHash).toBe('<redacted>')

    const draftBeforeFinalize = JSON.parse(
      readFileSync(join(dir, 'setup.json'), 'utf8'),
    ) as {
      draft: {
        agents: Record<string, unknown>
        workspaces: Record<string, unknown>
        alexa: { enabledLocales: string[]; defaultLocale: string }
        defaults: { agentId: string }
      }
    }
    expect(Object.keys(draftBeforeFinalize.draft.agents)).toEqual([
      'generic-cli',
      'codex',
    ])
    expect(draftBeforeFinalize.draft.workspaces).toHaveProperty('repo')
    expect(draftBeforeFinalize.draft.alexa.enabledLocales).toEqual([
      'en-US',
      'es-ES',
    ])
    expect(draftBeforeFinalize.draft.alexa.defaultLocale).toBe('es-ES')
    expect(draftBeforeFinalize.draft.defaults.agentId).toBe('codex')

    const skillConfigureCapture = captureIo()
    expect(
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.dual',
        endpointUrl: 'https://voice.example.test/alexa',
        sslCert: 'Trusted',
        yes: true,
        json: true,
        io: skillConfigureCapture.io,
        interactive: false,
      }),
    ).toBe(0)

    const resumeCapture = captureIo()
    expect(
      await runSetup({
        configPath,
        resume: true,
        userId: ['amzn1.ask.account.dual'],
        yes: true,
        json: true,
        io: resumeCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(parseJson(resumeCapture.out)).toMatchObject({ status: 'ready' })
    expect(existsSync(join(dir, 'setup.json'))).toBe(false)
    expect(existsSync(configPath)).toBe(true)

    const config = readConfig(configPath) as {
      alexa: {
        applicationId: string
        allowedUserIds: string[]
        endpointUrl: string
        sslCertificateType: string
        enabledLocales: string[]
        defaultLocale: string
      }
      agents: Record<string, { displayName: string; enabled: boolean }>
      workspaces: Record<string, { displayName: string }>
      defaults: { agentId: string; securityMode: string }
    }
    expect(config.alexa).toMatchObject({
      applicationId: 'amzn1.ask.skill.dual',
      allowedUserIds: ['amzn1.ask.account.dual'],
      endpointUrl: 'https://voice.example.test/alexa',
      sslCertificateType: 'Trusted',
      enabledLocales: ['en-US', 'es-ES'],
      defaultLocale: 'es-ES',
    })
    expect(config.agents['codex']).toMatchObject({
      displayName: 'Codex CLI',
      enabled: true,
    })
    expect(config.agents['generic-cli']).toMatchObject({
      enabled: true,
    })
    expect(config.workspaces['repo']).toMatchObject({
      displayName: 'Repo Updated',
    })
    expect(config.defaults).toMatchObject({
      agentId: 'codex',
    })
  })

  it('removes agents, workspaces, locales, and invocation overrides in setup mode', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'config.json')
    expect(
      await runSetupInit({
        configPath,
        agent: ['generic-cli'],
        locale: ['en-US'],
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runAgentsAdd({
        configPath,
        driver: 'codex',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runAgentsRemove('codex', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      Object.keys(
        loadSetupState(join(dir, 'setup.json'))?.draft['agents'] as object,
      ),
    ).toEqual(['generic-cli'])

    expect(
      await runWorkspacesAdd('first', {
        configPath,
        path: dir,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runWorkspacesAdd('second', {
        configPath,
        path: dir,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runWorkspacesDefault('second', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runWorkspacesRemove('first', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const afterWorkspaces = loadSetupState(join(dir, 'setup.json'))
    expect(afterWorkspaces).not.toBeNull()
    expect(Object.keys(afterWorkspaces!.draft['workspaces'] as object)).toEqual(
      ['second'],
    )
    expect(
      (afterWorkspaces!.draft['defaults'] as { workspaceId: string })
        .workspaceId,
    ).toBe('second')

    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'es-ES.json'),
      ),
    ).toBe(true)
    expect(
      await runLocalesDisable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'es-ES.json'),
      ),
    ).toBe(false)
    const afterLocale = loadSetupState(join(dir, 'setup.json'))
    expect(afterLocale).not.toBeNull()
    expect(
      (afterLocale!.draft['alexa'] as { enabledLocales: string[] })
        .enabledLocales,
    ).toEqual(['en-US'])

    expect(
      await runInvocationSet(['my', 'coding', 'agent'], {
        configPath,
        locale: 'en-US',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    expect(
      await runInvocationReset({
        configPath,
        locale: 'en-US',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const showCapture = captureIo()
    expect(
      await runInvocationShow({
        configPath,
        json: true,
        io: showCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const show = parseJson(showCapture.out) as {
      data: Array<{ locale: string; invocationName: string; source: string }>
    }
    expect(show.data.find((row) => row.locale === 'en-US')).toMatchObject({
      locale: 'en-US',
      invocationName: 'my agent',
      source: 'default',
    })
    expect(existsSync(configPath)).toBe(false)
  })
})

describe('day-2 backup preservation', () => {
  it('keeps config and skill-package backups for mutations against a finalized config', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      enabledLocales: ['en-US'],
      invocationNames: { 'en-US': 'my agent' },
    })
    const initialCapture = captureIo()
    expect(
      await runLocalesEnable('es-ES', {
        configPath,
        yes: true,
        json: true,
        io: initialCapture.io,
        interactive: false,
      }),
    ).toBe(0)
    const capture = captureIo()
    expect(
      await runLocalesEnable('es-MX', {
        configPath,
        yes: true,
        json: true,
        io: capture.io,
        interactive: false,
      }),
    ).toBe(0)
    const payload = parseJson(capture.out) as { backupPaths: string[] }
    const packageBackups = readdirSync(dir).filter((entry) =>
      entry.startsWith('skill-package.backup-'),
    )
    expect(packageBackups.length).toBeGreaterThan(0)
    expect(
      payload.backupPaths.some((path) =>
        path.includes('skill-package.backup-'),
      ),
    ).toBe(true)
    expect(
      payload.backupPaths.some((path) => path.includes('config.json.backup-')),
    ).toBe(true)
    expect(existsSync(join(dir, packageBackups[0]!, 'skill.json'))).toBe(true)
    expect(
      existsSync(
        join(dir, 'skill-package', 'interactionModels', 'custom', 'es-MX.json'),
      ),
    ).toBe(true)
  })
})
