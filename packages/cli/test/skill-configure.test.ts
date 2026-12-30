import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runSetupInit } from '../src/commands/setup-init.js'
import { runSkillConfigure } from '../src/commands/skill.js'
import {
  loadSetupState,
  serializeSetupState,
} from '../src/config/setup-state.js'
import { captureIo, readConfig, tempDir, writeCliConfig } from './helpers.js'

function parseJson(lines: readonly string[]): Record<string, unknown> {
  return JSON.parse(lines.join('\n')) as Record<string, unknown>
}

function readSkillPackage(dir: string): {
  apis: { custom: { endpoint: { uri: string; sslCertificateType: string } } }
} {
  return JSON.parse(
    readFileSync(join(dir, 'skill-package', 'skill.json'), 'utf8'),
  ) as {
    apis: { custom: { endpoint: { uri: string; sslCertificateType: string } } }
  }
}

describe('aata skill configure', () => {
  it('updates setup.json, advances the stage, and regenerates skill-package', async () => {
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

    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://voice.example.test/alexa',
      sslCert: 'Trusted',
      skillId: 'amzn1.ask.skill.configured',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      nextSteps: string[]
    }
    expect(payload.status).toBe('updated')
    expect(payload.changed).toBe(true)
    expect(payload.nextSteps.join('\n')).toContain(
      `aata --config ${configPath} skill deploy`,
    )
    expect(payload.nextSteps.join('\n')).toContain(
      `aata --config ${configPath} setup pair`,
    )

    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state?.stage).toBe('console_ready')
    expect(state?.applicationId).toBe('amzn1.ask.skill.configured')
    expect(state?.draft).toMatchObject({
      alexa: {
        endpointUrl: 'https://voice.example.test/alexa',
        sslCertificateType: 'Trusted',
      },
    })
    expect(state).not.toBeNull()
    const draftAlexa = (state!.draft as { alexa: Record<string, unknown> })
      .alexa
    expect(draftAlexa['applicationId']).toBeUndefined()
    expect(draftAlexa['allowedUserIds']).toBeUndefined()
    const skillPackage = readSkillPackage(dir)
    expect(skillPackage.apis.custom.endpoint).toEqual({
      uri: 'https://voice.example.test/alexa',
      sslCertificateType: 'Trusted',
    })
  })

  it('updates config.json and regenerates skill-package in config mode', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://config.example.test/alexa',
      sslCert: 'Wildcard',
      skillId: 'amzn1.ask.skill.newid',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      data: { mode: string; applicationId: string }
      nextSteps: string[]
    }
    expect(payload.status).toBe('updated')
    expect(payload.data).toMatchObject({
      mode: 'config',
      applicationId: 'amzn1.ask.skill.newid',
    })
    expect(payload.nextSteps.join('\n')).toContain(
      `aata --config ${configPath} skill deploy`,
    )
    expect(payload.nextSteps.join('\n')).toContain(
      `Restart "aata --config ${configPath} start"`,
    )

    const config = readConfig(configPath) as {
      alexa: {
        applicationId: string
        endpointUrl: string
        sslCertificateType: string
      }
    }
    expect(config.alexa).toMatchObject({
      applicationId: 'amzn1.ask.skill.newid',
      endpointUrl: 'https://config.example.test/alexa',
      sslCertificateType: 'Wildcard',
    })
    const skillPackage = readSkillPackage(dir)
    expect(skillPackage.apis.custom.endpoint).toEqual({
      uri: 'https://config.example.test/alexa',
      sslCertificateType: 'Wildcard',
    })
  })

  it('normalizes a trailing-slash endpoint and prints a notice', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://example.com/alexa/',
      yes: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    expect(capture.out.join('\n')).toContain(
      'Normalized endpoint URL trailing slash: https://example.com/alexa',
    )
    const config = readConfig(configPath) as {
      alexa: { endpointUrl: string }
    }
    expect(config.alexa.endpointUrl).toBe('https://example.com/alexa')
    expect(readSkillPackage(dir).apis.custom.endpoint.uri).toBe(
      'https://example.com/alexa',
    )
  })

  it('rejects loopback endpoints with ENDPOINT_INVALID', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://localhost/alexa',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(1)
    const payload = parseJson(capture.out) as {
      error: { code: string; message: string }
    }
    expect(payload.error.code).toBe('ENDPOINT_INVALID')
    expect(payload.error.message).toContain('loopback')
  })

  it('rejects no-op, placeholder, and non-HTTPS endpoint inputs', async () => {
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
    const beforeSetup = readFileSync(join(dir, 'setup.json'), 'utf8')
    const beforePackage = readFileSync(
      join(dir, 'skill-package', 'skill.json'),
      'utf8',
    )

    const noChanges = captureIo()
    expect(
      await runSkillConfigure({
        configPath,
        yes: true,
        json: true,
        io: noChanges.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(noChanges.out)).toMatchObject({
      error: { code: 'SKILL_CONFIGURE_NO_CHANGES' },
    })

    const placeholder = captureIo()
    expect(
      await runSkillConfigure({
        configPath,
        endpointUrl: 'https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa',
        yes: true,
        json: true,
        io: placeholder.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(placeholder.out)).toMatchObject({
      error: { code: 'ENDPOINT_INVALID' },
    })

    const nonHttps = captureIo()
    expect(
      await runSkillConfigure({
        configPath,
        endpointUrl: 'http://voice.example.test/alexa',
        yes: true,
        json: true,
        io: nonHttps.io,
        interactive: false,
      }),
    ).toBe(1)
    expect(parseJson(nonHttps.out)).toMatchObject({
      error: { code: 'ENDPOINT_INVALID' },
    })
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).toBe(beforeSetup)
    expect(readFileSync(join(dir, 'skill-package', 'skill.json'), 'utf8')).toBe(
      beforePackage,
    )
  })

  it('quotes custom --config paths in nextSteps without nested single quotes', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'my config', 'config.json')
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
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      skillId: 'amzn1.ask.skill.custompath',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as { nextSteps: string[] }
    const next = payload.nextSteps.join('\n')
    expect(next).toContain(`"aata --config '${configPath}' skill deploy"`)
    expect(next).toContain(`"aata --config '${configPath}' setup pair"`)
    expect(next).not.toContain("'aata --config")
  })

  it('warns and recommends re-pairing when --skill-id changes', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir, {
      applicationId: 'amzn1.ask.skill.old',
      allowedUserIds: ['amzn1.ask.account.existing'],
    })
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      skillId: 'amzn1.ask.skill.new',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      data: Record<string, unknown>
      nextSteps: string[]
    }
    expect(payload.data.rePairRecommended).toBe(true)
    expect(payload.nextSteps[0]).toBe(
      `Re-pair your Alexa userId for the new skill: run "aata --config ${configPath} setup pair --timeout 180" and add it with "aata --config ${configPath} security users add <userId>".`,
    )

    const unchanged = captureIo()
    const unchangedCode = await runSkillConfigure({
      configPath,
      skillId: 'amzn1.ask.skill.new',
      yes: true,
      json: true,
      io: unchanged.io,
      interactive: false,
    })
    expect(unchangedCode).toBe(0)
    const unchangedPayload = parseJson(unchanged.out) as {
      data: Record<string, unknown>
      nextSteps: string[]
    }
    expect(unchangedPayload.data.rePairRecommended).toBeUndefined()
    expect(unchangedPayload.nextSteps.join('\n')).not.toContain('Re-pair')

    const humanDir = tempDir()
    const humanConfig = writeCliConfig(humanDir, {
      applicationId: 'amzn1.ask.skill.old',
      allowedUserIds: ['amzn1.ask.account.existing'],
    })
    const human = captureIo()
    expect(
      await runSkillConfigure({
        configPath: humanConfig,
        skillId: 'amzn1.ask.skill.new',
        yes: true,
        io: human.io,
        interactive: false,
      }),
    ).toBe(0)
    expect(human.out.join('\n')).toContain(
      'Warning: Alexa userIds are unique per skill. Your existing allowedUserIds were paired with a different skill and will be rejected (HTTP 403) until you re-pair.',
    )
  })

  it('supports --regenerate-package without changing configuration', async () => {
    const dir = tempDir()
    const configPath = writeCliConfig(dir)
    rmSync(join(dir, 'skill-package'), { recursive: true, force: true })
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(false)
    const beforeConfig = readFileSync(configPath, 'utf8')
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      regeneratePackage: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    expect(readFileSync(configPath, 'utf8')).toBe(beforeConfig)
    expect(existsSync(join(dir, 'skill-package', 'skill.json'))).toBe(true)
  })

  it('plans --dry-run without writing setup.json or skill-package', async () => {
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
    const beforeSetup = readFileSync(join(dir, 'setup.json'), 'utf8')
    const beforePackage = readFileSync(
      join(dir, 'skill-package', 'skill.json'),
      'utf8',
    )
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://dry.example.test/alexa',
      sslCert: 'Trusted',
      skillId: 'amzn1.ask.skill.dry',
      dryRun: true,
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const payload = parseJson(capture.out) as {
      status: string
      changed: boolean
      actions: unknown[]
    }
    expect(payload.status).toBe('planned')
    expect(payload.changed).toBe(false)
    expect(payload.actions.length).toBeGreaterThan(0)
    expect(readFileSync(join(dir, 'setup.json'), 'utf8')).toBe(beforeSetup)
    expect(readFileSync(join(dir, 'skill-package', 'skill.json'), 'utf8')).toBe(
      beforePackage,
    )
    expect(existsSync(configPath)).toBe(false)
  })

  it('preserves the pairing stage when configuring a pairing draft', async () => {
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
      await runSkillConfigure({
        configPath,
        skillId: 'amzn1.ask.skill.pairing',
        yes: true,
        json: true,
        io: captureIo().io,
        interactive: false,
      }),
    ).toBe(0)
    const state = loadSetupState(join(dir, 'setup.json'))
    expect(state).not.toBeNull()
    writeFileSync(
      join(dir, 'setup.json'),
      serializeSetupState({ ...state!, stage: 'pairing' }),
    )
    const capture = captureIo()
    const code = await runSkillConfigure({
      configPath,
      endpointUrl: 'https://pairing.example.test/alexa',
      sslCert: 'Trusted',
      yes: true,
      json: true,
      io: capture.io,
      interactive: false,
    })
    expect(code).toBe(0)
    const updated = loadSetupState(join(dir, 'setup.json'))
    expect(updated?.stage).toBe('pairing')
    expect(updated?.applicationId).toBe('amzn1.ask.skill.pairing')
    expect(updated?.draft).toMatchObject({
      alexa: {
        endpointUrl: 'https://pairing.example.test/alexa',
        sslCertificateType: 'Trusted',
      },
    })
    expect(readSkillPackage(dir).apis.custom.endpoint).toEqual({
      uri: 'https://pairing.example.test/alexa',
      sslCertificateType: 'Trusted',
    })
  })
})
