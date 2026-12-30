#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Command, CommanderError } from 'commander'
import type * as AgentsCommands from './commands/agents.js'
import type * as WorkspacesCommands from './commands/workspaces.js'
import type * as LocalesCommands from './commands/locales.js'
import type * as SecurityCommands from './commands/security.js'
import type * as InvocationCommands from './commands/invocation.js'
import type * as ConfigCommands from './commands/config.js'
import type * as EchoCommands from './commands/echo.js'
import type * as SkillCommands from './commands/skill.js'
import type * as SetupCommands from './commands/setup.js'
import type * as SetupStatusCommands from './commands/setup-status.js'
import type * as SetupInitCommands from './commands/setup-init.js'
import type * as SetupPairCommands from './commands/setup-pair.js'
import type * as DoctorCommands from './commands/doctor.js'
import type * as StartCommands from './commands/start.js'
import type * as CommonCommands from './commands/common.js'
import { suppressSqliteExperimentalWarning } from './node-warnings.js'
import { isStandaloneBunBinary } from './runtime.js'

suppressSqliteExperimentalWarning()

function readPackageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  const parsed = JSON.parse(raw) as { version?: unknown }
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('Package manifest is missing a valid version string')
  }
  return parsed.version
}

export const CLI_VERSION = readPackageVersion()

interface StartCliOptions {
  port?: string
  localPort?: string
}

interface EchoSetupCommandOptions {
  binary?: string
  device?: string
  announce?: boolean
  proactive?: boolean
  disable?: boolean
}

interface LocaleCliOptions {
  default?: string
}

interface InvocationCliOptions {
  locale?: string
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value]
}

function parseStrictIntOption(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN
}

function globalOptions(program: Command): CommonCommands.GlobalCliOptions {
  const options = program.opts<{
    config?: string
    dryRun?: boolean
    json?: boolean
    yes?: boolean
    accessible?: boolean
  }>()
  return {
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.dryRun === true ? { dryRun: true } : {}),
    ...(options.json === true ? { json: true } : {}),
    ...(options.yes === true ? { yes: true } : {}),
    ...(options.accessible === true ? { accessible: true } : {}),
  }
}

function addAgentOptions(command: Command): Command {
  return command
    .option('--id <agentId>', 'agent id (defaults to the driver id)')
    .option('--display-name <name>', 'display name')
    .option('--alias <alias>', 'spoken alias (repeatable)', collect, [])
    .option('--enabled', 'enable the agent')
    .option('--no-enabled', 'disable the agent')
    .option('--driver-config <json>', 'advanced driverConfig JSON object')
    .option('--command <command>', 'driver executable')
    .option('--model <model>', 'model name')
    .option('--profile <profile>', 'profile name')
    .option('--opencode-binary <binary>', 'OpenCode executable')
    .option('--base-url <url>', 'base URL')
    .option('--opencode-version <version>', 'OpenCode version preference')
    .option('--transport <transport>', 'transport preference')
    .option('--hermes-binary <binary>', 'Hermes executable')
    .option('--agy-binary <binary>', 'Antigravity executable')
    .option('--effort <level>', 'Antigravity reasoning effort')
    .option('--sandbox', 'enable Antigravity terminal sandbox')
    .option('--no-sandbox', 'disable Antigravity terminal sandbox')
    .option('--http-mode <mode>', 'HTTP agent mode')
    .option(
      '--bearer-token-env <name>',
      'environment variable containing a bearer token',
    )
    .option(
      '--bearer-token <token>',
      'bearer token (prefer an environment variable)',
    )
    .option('--auth-username <username>', 'HTTP username')
    .option('--auth-password <password>', 'HTTP password')
    .option(
      '--auto-permission-mode <mode>',
      'Claude permission mode for auto writes',
    )
    .option('--write-sandbox <mode>', 'Codex write sandbox')
    .option('--arg <value>', 'argument (repeatable)', collect, [])
    .option(
      '--env <KEY=VALUE>',
      'driver environment entry (repeatable)',
      collect,
      [],
    )
    .option('--args-template <json>', 'generic-cli argsTemplate JSON array')
    .option('--output-mode <mode>', 'generic-cli output mode')
}

export function buildProgram(): Command {
  const program = new Command()
  program
    .name('aata')
    .description(
      'AATA: self-hosted bridge that connects AI agents to Amazon Alexa',
    )
    .version(CLI_VERSION)
    .option('-c, --config <path>', 'override ~/.any-agent-alexa/config.json')
    .option('--dry-run', 'print the resolved plan without applying changes')
    .option('--json', 'print a redacted JSON result')
    .option('--yes', 'approve the resolved scope without prompting')
    .option('--accessible', 'use accessible prompt rendering')
  program.configureHelp({ showGlobalOptions: true })

  const setupLeafHelp = (command: Command): Command =>
    command.configureHelp({
      showGlobalOptions: true,
      visibleGlobalOptions: () =>
        program.options.filter((option) => !option.hidden),
    })

  const setup = program
    .command('setup')
    .description('Guided first-run setup, reconciliation and resume')
    .option('--resume', 'resume a setup after the manual Alexa console steps')
    .option('--application-id <id>', 'Alexa Skill ID')
    .option('--user-id <id>', 'allowed Alexa user ID (repeatable)', collect, [])
    .option(
      '--agent <driver>',
      'agent driver to enable (repeatable)',
      collect,
      [],
    )
    .option('--locale <locale>', 'locale to enable (repeatable)', collect, [])
    .option('--default-locale <locale>', 'default Alexa locale')
    .option('--default-agent <agentId>', 'default agent id')
    .option('--workspace <path>', 'workspace path (repeatable)', collect, [])
    .option('--default-workspace <workspaceId>', 'default workspace id')
    .option('--mode <mode>', 'default security mode')
    .option('--pin <digits>', '4-digit verbal PIN for confirm-write')
    .option('--endpoint-url <url>', 'public HTTPS URL ending in /alexa')
    .option(
      '--ssl-cert <type>',
      'Alexa endpoint certificate type: Wildcard or Trusted',
    )
    .option(
      '--deploy-skill',
      'deploy the Alexa skill with ask-cli during setup',
    )
    .option(
      '--invocation <locale=phrase>',
      'invocation name override (repeatable)',
      collect,
      [],
    )
    .option('--create-directory', 'create missing workspace directories')
    .action(async (options: SetupCommands.SetupCommandOptions) => {
      const { runSetup } = await import('./commands/setup.js')
      process.exitCode = await runSetup({
        ...globalOptions(program),
        ...options,
      })
    })

  setupLeafHelp(
    setup
      .command('status')
      .description(
        'Read-only preflight of runtime, onboarding state and tools',
      ),
  ).action(async () => {
    const { runSetupStatus } = await import('./commands/setup-status.js')
    process.exitCode = await runSetupStatus(globalOptions(program))
  })

  setupLeafHelp(
    setup
      .command('init')
      .description('Initialize a resumable setup draft without prompts'),
  )
    .option(
      '--agent <driver>',
      'agent driver to enable (repeatable)',
      collect,
      [],
    )
    .option('--locale <locale>', 'locale to enable (repeatable)', collect, [])
    .option('--default-locale <locale>', 'default Alexa locale')
    .option('--default-agent <agentId>', 'default agent id')
    .option('--workspace <path>', 'workspace path (repeatable)', collect, [])
    .option('--default-workspace <workspaceId>', 'default workspace id')
    .option('--mode <mode>', 'default security mode')
    .option('--pin <digits>', '4-digit verbal PIN for confirm-write')
    .option('--endpoint-url <url>', 'public HTTPS URL ending in /alexa')
    .option(
      '--ssl-cert <type>',
      'Alexa endpoint certificate type: Wildcard or Trusted',
    )
    .option(
      '--invocation <locale=phrase>',
      'invocation name override (repeatable)',
      collect,
      [],
    )
    .option('--create-directory', 'create missing workspace directories')
    .option('--force', 'replace an existing setup.json draft')
    .action(async (options: SetupInitCommands.SetupInitOptions) => {
      const { runSetupInit } = await import('./commands/setup-init.js')
      // Commander assigns options shared with the root setup command to the
      // parent command even when they appear after `init`.
      const parent = setup.opts<SetupInitCommands.SetupInitOptions>()
      const merged: SetupInitCommands.SetupInitOptions = {
        ...globalOptions(program),
      }
      for (const key of [
        'agent',
        'locale',
        'defaultLocale',
        'defaultAgent',
        'workspace',
        'defaultWorkspace',
        'mode',
        'pin',
        'endpointUrl',
        'sslCert',
        'invocation',
        'createDirectory',
      ] as const) {
        const childValue = options[key]
        const value =
          Array.isArray(childValue) && childValue.length === 0
            ? parent[key]
            : childValue !== undefined
              ? childValue
              : parent[key]
        if (value !== undefined) {
          ;(merged as Record<string, unknown>)[key] = value
        }
      }
      if (options.force === true) {
        merged.force = true
      }
      if (program.opts().json === true) {
        merged.json = true
      }
      process.exitCode = await runSetupInit(merged)
    })

  setupLeafHelp(
    setup
      .command('pair')
      .description('Capture a verified Alexa user ID without writing files')
      .option('--application-id <id>', 'Alexa Skill ID')
      .option('--port <n>', 'local port for the pairing listener')
      .option('--timeout <seconds>', 'pairing timeout in seconds (5-600)'),
  ).action(
    async (options: {
      applicationId?: string
      port?: string
      timeout?: string
    }) => {
      const { runSetupPair } = await import('./commands/setup-pair.js')
      const port = parseStrictIntOption(options.port)
      const timeout = parseStrictIntOption(options.timeout)
      const parent = setup.opts<{ applicationId?: string }>()
      const applicationId = options.applicationId ?? parent.applicationId
      process.exitCode = await runSetupPair({
        ...globalOptions(program),
        ...(applicationId !== undefined ? { applicationId } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      })
    },
  )

  program
    .command('start')
    .description('Start the Alexa webhook and loopback admin API')
    .option('--port <n>', 'public webhook port')
    .option('--local-port <n>', 'local admin API port')
    .action(async (options: StartCliOptions) => {
      const { formatInvalidPortMessage, isValidPortNumber, runStart } =
        await import('./commands/start.js')
      const port = parseStrictIntOption(options.port)
      const localPort = parseStrictIntOption(options.localPort)
      for (const [flag, raw, parsed] of [
        ['--port', options.port, port],
        ['--local-port', options.localPort, localPort],
      ] as const) {
        if (
          raw !== undefined &&
          (parsed === undefined || !isValidPortNumber(parsed))
        ) {
          process.stderr.write(`${formatInvalidPortMessage(flag, raw)}\n`)
          process.exitCode = 1
          return
        }
      }
      const global = globalOptions(program)
      process.exitCode = await runStart({
        ...(global.config !== undefined ? { configPath: global.config } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(localPort !== undefined ? { localPort } : {}),
      })
    })

  program
    .command('doctor')
    .description('Check runtime, config, security, database and drivers')
    .action(async () => {
      const { runDoctor } = await import('./commands/doctor.js')
      const global = globalOptions(program)
      process.exitCode = await runDoctor({
        ...(global.config !== undefined ? { configPath: global.config } : {}),
        ...(global.json === true ? { json: true } : {}),
      })
    })

  const agents = program.command('agents').description('Manage agents')
  agents
    .command('list')
    .description('List configured agents')
    .action(async () => {
      const { runAgentsList } = await import('./commands/agents.js')
      process.exitCode = await runAgentsList(globalOptions(program))
    })
  addAgentOptions(
    agents
      .command('add')
      .description('Add an agent interactively or from flags')
      .argument('[driver]', 'driver kind'),
  ).action(
    async (
      driver: string | undefined,
      options: AgentsCommands.AgentCommandOptions,
    ) => {
      const { runAgentsAdd } = await import('./commands/agents.js')
      process.exitCode = await runAgentsAdd({
        ...globalOptions(program),
        ...options,
        ...(driver !== undefined ? { driver } : {}),
      })
    },
  )
  addAgentOptions(
    agents
      .command('configure')
      .description('Configure an existing agent')
      .argument('<agentId>'),
  ).action(
    async (agentId: string, options: AgentsCommands.AgentCommandOptions) => {
      const { runAgentsConfigure } = await import('./commands/agents.js')
      process.exitCode = await runAgentsConfigure(agentId, {
        ...globalOptions(program),
        ...options,
      })
    },
  )
  agents
    .command('remove')
    .description('Remove an agent')
    .argument('<agentId>')
    .action(async (agentId: string) => {
      const { runAgentsRemove } = await import('./commands/agents.js')
      process.exitCode = await runAgentsRemove(agentId, globalOptions(program))
    })
  agents
    .command('default')
    .description('Set the default agent')
    .argument('<agentId>')
    .action(async (agentId: string) => {
      const { runAgentsDefault } = await import('./commands/agents.js')
      process.exitCode = await runAgentsDefault(agentId, globalOptions(program))
    })

  const workspaces = program
    .command('workspaces')
    .description('Manage workspaces')
  workspaces
    .command('list')
    .description('List configured workspaces')
    .action(async () => {
      const { runWorkspacesList } = await import('./commands/workspaces.js')
      process.exitCode = await runWorkspacesList(globalOptions(program))
    })
  const addWorkspaceOptions = (command: Command): Command =>
    command
      .option('--id <workspaceId>', 'workspace id')
      .option('--path <directory>', 'workspace directory')
      .option('--display-name <name>', 'display name')
      .option('--alias <alias>', 'spoken alias (repeatable)', collect, [])
      .option('--default-agent <agentId>', 'workspace default agent')
      .option('--create-directory', 'create an empty missing directory')
      .option(
        '--override <agent=mode>',
        'workspace security override (repeatable)',
        collect,
        [],
      )
  addWorkspaceOptions(
    workspaces
      .command('add')
      .description('Add a workspace')
      .argument('[workspaceId]', 'workspace id'),
  ).action(
    async (
      workspaceId: string | undefined,
      options: WorkspacesCommands.WorkspaceCommandOptions,
    ) => {
      const { runWorkspacesAdd } = await import('./commands/workspaces.js')
      process.exitCode = await runWorkspacesAdd(workspaceId, {
        ...globalOptions(program),
        ...options,
      })
    },
  )
  addWorkspaceOptions(
    workspaces
      .command('configure')
      .description('Configure an existing workspace')
      .argument('<workspaceId>'),
  ).action(
    async (
      workspaceId: string,
      options: WorkspacesCommands.WorkspaceCommandOptions,
    ) => {
      const { runWorkspacesConfigure } =
        await import('./commands/workspaces.js')
      process.exitCode = await runWorkspacesConfigure(workspaceId, {
        ...globalOptions(program),
        ...options,
      })
    },
  )
  workspaces
    .command('remove')
    .description('Remove a workspace')
    .argument('<workspaceId>')
    .action(async (workspaceId: string) => {
      const { runWorkspacesRemove } = await import('./commands/workspaces.js')
      process.exitCode = await runWorkspacesRemove(
        workspaceId,
        globalOptions(program),
      )
    })
  workspaces
    .command('default')
    .description('Set the default workspace')
    .argument('<workspaceId>')
    .action(async (workspaceId: string) => {
      const { runWorkspacesDefault } = await import('./commands/workspaces.js')
      process.exitCode = await runWorkspacesDefault(
        workspaceId,
        globalOptions(program),
      )
    })

  const locales = program.command('locales').description('Manage Alexa locales')
  locales
    .command('list')
    .description('List supported and enabled locales')
    .action(async () => {
      const { runLocalesList } = await import('./commands/locales.js')
      process.exitCode = await runLocalesList(globalOptions(program))
    })
  locales
    .command('enable')
    .description('Enable a locale and regenerate the skill package')
    .argument('<locale>')
    .action(async (locale: string) => {
      const { runLocalesEnable } = await import('./commands/locales.js')
      process.exitCode = await runLocalesEnable(locale, globalOptions(program))
    })
  locales
    .command('disable')
    .description('Disable a locale and regenerate the skill package')
    .argument('<locale>')
    .option('--default <locale>', 'replacement default locale')
    .action(async (locale: string, options: LocaleCliOptions) => {
      const { runLocalesDisable } = await import('./commands/locales.js')
      process.exitCode = await runLocalesDisable(locale, {
        ...globalOptions(program),
        ...(options.default !== undefined
          ? { defaultLocale: options.default }
          : {}),
      })
    })
  locales
    .command('default')
    .description('Set the default locale and regenerate the skill package')
    .argument('<locale>')
    .action(async (locale: string) => {
      const { runLocalesDefault } = await import('./commands/locales.js')
      process.exitCode = await runLocalesDefault(locale, globalOptions(program))
    })

  const security = program
    .command('security')
    .description('Show and change security settings')
  security
    .command('show')
    .description('Show resolved security modes and their source')
    .action(async () => {
      const { runSecurityShow } = await import('./commands/security.js')
      process.exitCode = await runSecurityShow(globalOptions(program))
    })
  security
    .command('mode')
    .description('Set an agent or workspace security mode')
    .option('--agent <agentId>', 'agent id')
    .option('--workspace <workspaceId>', 'workspace id')
    .option('--mode <mode>', 'read-only, confirm-write or auto')
    .option('--pin <digits>', '4-digit PIN to configure with confirm-write')
    .action(
      async (options: {
        agent?: string
        workspace?: string
        mode?: string
        pin?: string
      }) => {
        const { runSecurityMode } = await import('./commands/security.js')
        process.exitCode = await runSecurityMode({
          ...globalOptions(program),
          ...options,
        })
      },
    )
  security
    .command('pin')
    .description('Set or clear the verbal PIN')
    .option('--pin <digits>', '4-digit PIN for automation')
    .option('--clear', 'remove the configured PIN')
    .action(async (options: { pin?: string; clear?: boolean }) => {
      const { runSecurityPin } = await import('./commands/security.js')
      process.exitCode = await runSecurityPin({
        ...globalOptions(program),
        ...options,
      })
    })

  const securityUsers = security
    .command('users')
    .description('Manage the allowed Alexa user allowlist')
  securityUsers
    .command('list')
    .description('List allowed Alexa user IDs')
    .action(async () => {
      const { runSecurityUsersList } = await import('./commands/security.js')
      process.exitCode = await runSecurityUsersList(globalOptions(program))
    })
  securityUsers
    .command('add')
    .description('Allow an Alexa user ID')
    .argument('<userId>', 'Alexa user ID')
    .action(async (userId: string) => {
      const { runSecurityUsersAdd } = await import('./commands/security.js')
      process.exitCode = await runSecurityUsersAdd(
        userId,
        globalOptions(program),
      )
    })
  securityUsers
    .command('remove')
    .description('Remove an allowed Alexa user ID')
    .argument('<userId>', 'Alexa user ID')
    .action(async (userId: string) => {
      const { runSecurityUsersRemove } = await import('./commands/security.js')
      process.exitCode = await runSecurityUsersRemove(
        userId,
        globalOptions(program),
      )
    })

  const invocation = program
    .command('invocation')
    .description('Manage invocation names')
  invocation
    .command('show')
    .description('Show invocation names for enabled locales')
    .action(async () => {
      const { runInvocationShow } = await import('./commands/invocation.js')
      process.exitCode = await runInvocationShow(globalOptions(program))
    })
  invocation
    .command('set')
    .description('Set an invocation name override')
    .option('--locale <locale>', 'locale')
    .argument('<phrase...>', 'invocation phrase')
    .action(async (phrase: string[], options: InvocationCliOptions) => {
      const { runInvocationSet } = await import('./commands/invocation.js')
      process.exitCode = await runInvocationSet(phrase, {
        ...globalOptions(program),
        ...(options.locale !== undefined ? { locale: options.locale } : {}),
      })
    })
  invocation
    .command('reset')
    .description('Remove an invocation name override')
    .option('--locale <locale>', 'locale')
    .action(async (options: InvocationCliOptions) => {
      const { runInvocationReset } = await import('./commands/invocation.js')
      process.exitCode = await runInvocationReset({
        ...globalOptions(program),
        ...(options.locale !== undefined ? { locale: options.locale } : {}),
      })
    })

  const config = program.command('config').description('Inspect configuration')
  config
    .command('path')
    .description('Print the resolved config path')
    .action(async () => {
      const { runConfigPath } = await import('./commands/config.js')
      process.exitCode = await runConfigPath(globalOptions(program))
    })
  config
    .command('show')
    .description('Print the redacted effective configuration')
    .action(async () => {
      const { runConfigShow } = await import('./commands/config.js')
      process.exitCode = await runConfigShow(globalOptions(program))
    })

  const echo = program
    .command('echo')
    .description('Control Echo devices through alexacli')
  echo
    .command('devices')
    .description('List discovered Echo devices')
    .option('--binary <path>', 'alexacli executable')
    .action(async (options: { binary?: string }) => {
      const { runEchoDevices } = await import('./commands/echo.js')
      process.exitCode = await runEchoDevices({
        ...globalOptions(program),
        ...options,
      })
    })
  echo
    .command('speak')
    .description('Speak text on an Echo device')
    .argument('<text...>', 'text to speak')
    .option('-d, --device <name>', 'target Echo device')
    .option('--announce', 'announce on all Echo devices')
    .action(
      async (
        text: string[],
        options: { device?: string; announce?: boolean },
      ) => {
        const { runEchoSpeak } = await import('./commands/echo.js')
        process.exitCode = await runEchoSpeak({
          ...globalOptions(program),
          ...options,
          text: text.join(' '),
        })
      },
    )
  echo
    .command('command')
    .description('Send a natural-language command to Alexa')
    .argument('<text...>', 'command to send')
    .option('-d, --device <name>', 'target Echo device')
    .action(async (text: string[], options: { device?: string }) => {
      const { runEchoCommand } = await import('./commands/echo.js')
      process.exitCode = await runEchoCommand({
        ...globalOptions(program),
        ...options,
        text: text.join(' '),
      })
    })
  echo
    .command('ask')
    .description('Ask Alexa a question and print the response')
    .argument('<text...>', 'question to ask')
    .option('-d, --device <name>', 'target Echo device')
    .action(async (text: string[], options: { device?: string }) => {
      const { runEchoAsk } = await import('./commands/echo.js')
      process.exitCode = await runEchoAsk({
        ...globalOptions(program),
        ...options,
        text: text.join(' '),
      })
    })
  echo
    .command('bind')
    .description('Bind an observed Ask device id to an Echo')
    .option('-d, --device <name>', 'Echo friendly name')
    .option('--ask-device-id <id>', 'Ask device id to bind')
    .action(async (options: { device?: string; askDeviceId?: string }) => {
      const { runEchoBind } = await import('./commands/echo.js')
      process.exitCode = await runEchoBind({
        ...globalOptions(program),
        ...options,
      })
    })
  echo
    .command('setup')
    .description('Configure Echo outbound announcements and reverse control')
    .option('--binary <path>', 'alexacli executable')
    .option('--device <name>', 'default Echo device name')
    .option('--announce', 'announce on all Echo devices')
    .option('--proactive', 'enable proactive Echo notifications')
    .option('--no-proactive', 'disable proactive Echo notifications')
    .option('--disable', 'disable Echo outbound and echo-default notifications')
    .action(async (options: EchoSetupCommandOptions) => {
      const { runEchoSetup } = await import('./commands/echo.js')
      process.exitCode = await runEchoSetup({
        ...globalOptions(program),
        ...options,
      })
    })

  const skill = program
    .command('skill')
    .description('Authenticate, deploy and inspect the Alexa skill via ask-cli')
  skill
    .command('auth')
    .description('Authenticate ask-cli and list Amazon developer vendors')
    .option('--profile <name>', 'ask-cli profile')
    .option('--binary <path>', 'ask executable')
    .option('--no-browser', 'pass --no-browser to ask configure')
    .action(async (options: SkillCommands.SkillCommandOptions) => {
      const { runSkillAuth } = await import('./commands/skill.js')
      process.exitCode = await runSkillAuth({
        ...globalOptions(program),
        ...options,
      })
    })
  skill
    .command('deploy')
    .description('Create or update the development-stage Alexa skill')
    .option('--endpoint-url <url>', 'public HTTPS URL ending in /alexa')
    .option(
      '--ssl-cert <type>',
      'Alexa endpoint certificate type: Wildcard or Trusted',
    )
    .option('--vendor-id <id>', 'Amazon developer vendor ID')
    .option('--skill-id <id>', 'existing Alexa skill ID to update')
    .option('--profile <name>', 'ask-cli profile')
    .option('--binary <path>', 'ask executable')
    .action(async (options: SkillCommands.SkillDeployCommandOptions) => {
      const { runSkillDeploy } = await import('./commands/skill.js')
      process.exitCode = await runSkillDeploy({
        ...globalOptions(program),
        ...options,
      })
    })
  skill
    .command('configure')
    .description(
      'Configure local Alexa skill settings and regenerate skill-package',
    )
    .option('--endpoint-url <url>', 'public HTTPS URL ending in /alexa')
    .option(
      '--ssl-cert <type>',
      'Alexa endpoint certificate type: Wildcard or Trusted',
    )
    .option('--skill-id <id>', 'Alexa skill ID (applicationId)')
    .option('--regenerate-package', 'force regeneration of the skill package')
    .action(async (options: SkillCommands.SkillConfigureCommandOptions) => {
      const { runSkillConfigure } = await import('./commands/skill.js')
      process.exitCode = await runSkillConfigure({
        ...globalOptions(program),
        ...options,
      })
    })
  skill
    .command('status')
    .description('Compare the remote development skill with local settings')
    .option('--profile <name>', 'ask-cli profile')
    .option('--binary <path>', 'ask executable')
    .action(async (options: SkillCommands.SkillCommandOptions) => {
      const { runSkillStatus } = await import('./commands/skill.js')
      process.exitCode = await runSkillStatus({
        ...globalOptions(program),
        ...options,
      })
    })
  skill
    .command('list')
    .description('List existing development-stage Alexa skills via ask-cli')
    .option('--vendor-id <id>', 'Amazon developer vendor ID')
    .option('--profile <name>', 'ask-cli profile')
    .option('--binary <path>', 'ask executable')
    .action(async (options: SkillCommands.SkillListCommandOptions) => {
      const { runSkillList } = await import('./commands/skill.js')
      process.exitCode = await runSkillList({
        ...globalOptions(program),
        ...options,
      })
    })

  return program
}

function collectValueOptionNames(program: Command): Set<string> {
  const names = new Set<string>()
  const visit = (command: Command): void => {
    for (const option of command.options) {
      if (option.required || option.optional) {
        if (option.long !== undefined) {
          names.add(option.long)
        }
        if (option.short !== undefined) {
          names.add(option.short)
        }
      }
    }
    for (const subcommand of command.commands) {
      visit(subcommand)
    }
  }
  visit(program)
  return names
}

interface ParsedArgvFlags {
  json: boolean
  configPath?: string
}

function parseArgvFlags(
  argv: readonly string[],
  valueOptions: ReadonlySet<string>,
): ParsedArgvFlags {
  let json = false
  let configPath: string | undefined
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) {
      continue
    }
    if (token === '--') {
      break
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--config' || token === '-c') {
      const next = argv[index + 1]
      index += 1
      if (next !== undefined && next !== '' && !next.startsWith('-')) {
        configPath = next
      }
      continue
    }
    if (token.startsWith('--config=')) {
      const value = token.slice('--config='.length)
      if (value !== '') {
        configPath = value
      }
      continue
    }
    if (token.startsWith('-c') && token.length > 2) {
      const value = token.slice(2)
      if (value !== '') {
        configPath = value
      }
      continue
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=')
      const name = equals === -1 ? token : token.slice(0, equals)
      if (equals === -1 && valueOptions.has(name)) {
        index += 1
      }
      continue
    }
    if (token.startsWith('-') && token.length > 1 && valueOptions.has(token)) {
      index += 1
    }
  }
  return {
    json,
    ...(configPath !== undefined ? { configPath } : {}),
  }
}

function applyCommanderErrorHandling(
  program: Command,
  jsonMode: boolean,
): void {
  program.exitOverride()
  if (jsonMode) {
    program.configureOutput({
      outputError: () => undefined,
      writeErr: () => undefined,
    })
  }
  for (const subcommand of program.commands) {
    applyCommanderErrorHandling(subcommand, jsonMode)
  }
}

async function resolveErrorConfigPath(
  explicit: string | undefined,
): Promise<string> {
  const [{ resolve }, { resolveConfigPath }] = await Promise.all([
    import('node:path'),
    import('@any-agent-alexa/core'),
  ])
  return resolve(resolveConfigPath(explicit))
}

function cleanedCommanderMessage(error: CommanderError): string {
  if (error.code === 'commander.help' || error.message === '(outputHelp)') {
    return 'missing required command or subcommand'
  }
  const cleaned = error.message.replace(/^error:\s*/i, '').trim()
  return cleaned === '' ? 'Invalid command line arguments.' : cleaned
}

export async function main(
  argv: readonly string[] = process.argv,
): Promise<number> {
  const program = buildProgram()
  const argvFlags = parseArgvFlags(argv, collectValueOptionNames(program))
  const jsonMode = argvFlags.json
  applyCommanderErrorHandling(program, jsonMode)
  try {
    await program.parseAsync([...argv], { from: 'node' })
    return typeof process.exitCode === 'number' ? process.exitCode : 0
  } catch (error) {
    if (!(error instanceof CommanderError)) {
      throw error
    }
    if (error.exitCode === 0) {
      process.exitCode = 0
      return 0
    }
    if (jsonMode) {
      const configPath = await resolveErrorConfigPath(argvFlags.configPath)
      const { defaultCliIo, writeJsonResult } = await import('./ui/output.js')
      writeJsonResult(defaultCliIo, {
        status: 'error',
        actions: [],
        changed: false,
        configPath,
        error: {
          code: 'INVALID_ARGUMENT',
          message: cleanedCommanderMessage(error),
        },
      })
      process.exitCode = 1
      return 1
    }
    const exitCode = error.exitCode > 0 ? error.exitCode : 1
    process.exitCode = exitCode
    return exitCode
  }
}

export interface DirectInvocationOptions {
  argv1?: string | undefined
  moduleUrl?: string | undefined
  isBunMain?: boolean | undefined
  versions?: { bun?: string | undefined } | undefined
  resolveRealpath?: ((path: string) => string) | undefined
}

export function isDirectInvocation(
  options: DirectInvocationOptions = {},
): boolean {
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  const moduleUrl = options.moduleUrl ?? import.meta.url
  const versions = options.versions ?? { bun: process.versions.bun }
  const bunVersion =
    typeof versions.bun === 'string' && versions.bun.length > 0
      ? versions.bun
      : undefined
  if (bunVersion !== undefined && options.isBunMain === true) {
    return true
  }
  if (
    isStandaloneBunBinary(
      bunVersion !== undefined ? { bun: bunVersion } : undefined,
      options.moduleUrl,
    )
  ) {
    return argv1 !== undefined || options.isBunMain === true
  }
  if (argv1 === undefined) {
    return false
  }
  const resolveRealpath = options.resolveRealpath ?? realpathSync
  try {
    return moduleUrl === pathToFileURL(resolveRealpath(argv1)).href
  } catch {
    return false
  }
}

function invokedDirectly(): boolean {
  return isDirectInvocation({
    argv1: process.argv[1],
    isBunMain: (import.meta as ImportMeta & { main?: boolean }).main === true,
    versions: { bun: process.versions.bun },
  })
}

if (invokedDirectly()) {
  void main().catch((error: unknown) => {
    console.error((error as Error).message)
    process.exitCode = 1
  })
}

export async function runSetup(
  ...args: Parameters<typeof SetupCommands.runSetup>
): ReturnType<typeof SetupCommands.runSetup> {
  const { runSetup: fn } = await import('./commands/setup.js')
  return fn(...args)
}

export async function runStart(
  ...args: Parameters<typeof StartCommands.runStart>
): ReturnType<typeof StartCommands.runStart> {
  const { runStart: fn } = await import('./commands/start.js')
  return fn(...args)
}

export async function runDoctor(
  ...args: Parameters<typeof DoctorCommands.runDoctor>
): ReturnType<typeof DoctorCommands.runDoctor> {
  const { runDoctor: fn } = await import('./commands/doctor.js')
  return fn(...args)
}

export async function diagnose(
  ...args: Parameters<typeof DoctorCommands.diagnose>
): ReturnType<typeof DoctorCommands.diagnose> {
  const { diagnose: fn } = await import('./commands/doctor.js')
  return fn(...args)
}

export async function runAgentsAdd(
  ...args: Parameters<typeof AgentsCommands.runAgentsAdd>
): ReturnType<typeof AgentsCommands.runAgentsAdd> {
  const { runAgentsAdd: fn } = await import('./commands/agents.js')
  return fn(...args)
}

export async function runAgentsConfigure(
  ...args: Parameters<typeof AgentsCommands.runAgentsConfigure>
): ReturnType<typeof AgentsCommands.runAgentsConfigure> {
  const { runAgentsConfigure: fn } = await import('./commands/agents.js')
  return fn(...args)
}

export async function runAgentsDefault(
  ...args: Parameters<typeof AgentsCommands.runAgentsDefault>
): ReturnType<typeof AgentsCommands.runAgentsDefault> {
  const { runAgentsDefault: fn } = await import('./commands/agents.js')
  return fn(...args)
}

export async function runAgentsList(
  ...args: Parameters<typeof AgentsCommands.runAgentsList>
): ReturnType<typeof AgentsCommands.runAgentsList> {
  const { runAgentsList: fn } = await import('./commands/agents.js')
  return fn(...args)
}

export async function runAgentsRemove(
  ...args: Parameters<typeof AgentsCommands.runAgentsRemove>
): ReturnType<typeof AgentsCommands.runAgentsRemove> {
  const { runAgentsRemove: fn } = await import('./commands/agents.js')
  return fn(...args)
}

export async function runWorkspacesAdd(
  ...args: Parameters<typeof WorkspacesCommands.runWorkspacesAdd>
): ReturnType<typeof WorkspacesCommands.runWorkspacesAdd> {
  const { runWorkspacesAdd: fn } = await import('./commands/workspaces.js')
  return fn(...args)
}

export async function runWorkspacesConfigure(
  ...args: Parameters<typeof WorkspacesCommands.runWorkspacesConfigure>
): ReturnType<typeof WorkspacesCommands.runWorkspacesConfigure> {
  const { runWorkspacesConfigure: fn } =
    await import('./commands/workspaces.js')
  return fn(...args)
}

export async function runWorkspacesDefault(
  ...args: Parameters<typeof WorkspacesCommands.runWorkspacesDefault>
): ReturnType<typeof WorkspacesCommands.runWorkspacesDefault> {
  const { runWorkspacesDefault: fn } = await import('./commands/workspaces.js')
  return fn(...args)
}

export async function runWorkspacesList(
  ...args: Parameters<typeof WorkspacesCommands.runWorkspacesList>
): ReturnType<typeof WorkspacesCommands.runWorkspacesList> {
  const { runWorkspacesList: fn } = await import('./commands/workspaces.js')
  return fn(...args)
}

export async function runWorkspacesRemove(
  ...args: Parameters<typeof WorkspacesCommands.runWorkspacesRemove>
): ReturnType<typeof WorkspacesCommands.runWorkspacesRemove> {
  const { runWorkspacesRemove: fn } = await import('./commands/workspaces.js')
  return fn(...args)
}

export async function runLocalesDefault(
  ...args: Parameters<typeof LocalesCommands.runLocalesDefault>
): ReturnType<typeof LocalesCommands.runLocalesDefault> {
  const { runLocalesDefault: fn } = await import('./commands/locales.js')
  return fn(...args)
}

export async function runLocalesDisable(
  ...args: Parameters<typeof LocalesCommands.runLocalesDisable>
): ReturnType<typeof LocalesCommands.runLocalesDisable> {
  const { runLocalesDisable: fn } = await import('./commands/locales.js')
  return fn(...args)
}

export async function runLocalesEnable(
  ...args: Parameters<typeof LocalesCommands.runLocalesEnable>
): ReturnType<typeof LocalesCommands.runLocalesEnable> {
  const { runLocalesEnable: fn } = await import('./commands/locales.js')
  return fn(...args)
}

export async function runLocalesList(
  ...args: Parameters<typeof LocalesCommands.runLocalesList>
): ReturnType<typeof LocalesCommands.runLocalesList> {
  const { runLocalesList: fn } = await import('./commands/locales.js')
  return fn(...args)
}

export async function runSecurityMode(
  ...args: Parameters<typeof SecurityCommands.runSecurityMode>
): ReturnType<typeof SecurityCommands.runSecurityMode> {
  const { runSecurityMode: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runSecurityPin(
  ...args: Parameters<typeof SecurityCommands.runSecurityPin>
): ReturnType<typeof SecurityCommands.runSecurityPin> {
  const { runSecurityPin: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runSecurityShow(
  ...args: Parameters<typeof SecurityCommands.runSecurityShow>
): ReturnType<typeof SecurityCommands.runSecurityShow> {
  const { runSecurityShow: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runSecurityUsersAdd(
  ...args: Parameters<typeof SecurityCommands.runSecurityUsersAdd>
): ReturnType<typeof SecurityCommands.runSecurityUsersAdd> {
  const { runSecurityUsersAdd: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runSecurityUsersList(
  ...args: Parameters<typeof SecurityCommands.runSecurityUsersList>
): ReturnType<typeof SecurityCommands.runSecurityUsersList> {
  const { runSecurityUsersList: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runSecurityUsersRemove(
  ...args: Parameters<typeof SecurityCommands.runSecurityUsersRemove>
): ReturnType<typeof SecurityCommands.runSecurityUsersRemove> {
  const { runSecurityUsersRemove: fn } = await import('./commands/security.js')
  return fn(...args)
}

export async function runInvocationReset(
  ...args: Parameters<typeof InvocationCommands.runInvocationReset>
): ReturnType<typeof InvocationCommands.runInvocationReset> {
  const { runInvocationReset: fn } = await import('./commands/invocation.js')
  return fn(...args)
}

export async function runInvocationSet(
  ...args: Parameters<typeof InvocationCommands.runInvocationSet>
): ReturnType<typeof InvocationCommands.runInvocationSet> {
  const { runInvocationSet: fn } = await import('./commands/invocation.js')
  return fn(...args)
}

export async function runInvocationShow(
  ...args: Parameters<typeof InvocationCommands.runInvocationShow>
): ReturnType<typeof InvocationCommands.runInvocationShow> {
  const { runInvocationShow: fn } = await import('./commands/invocation.js')
  return fn(...args)
}

export async function runConfigPath(
  ...args: Parameters<typeof ConfigCommands.runConfigPath>
): ReturnType<typeof ConfigCommands.runConfigPath> {
  const { runConfigPath: fn } = await import('./commands/config.js')
  return fn(...args)
}

export async function runConfigShow(
  ...args: Parameters<typeof ConfigCommands.runConfigShow>
): ReturnType<typeof ConfigCommands.runConfigShow> {
  const { runConfigShow: fn } = await import('./commands/config.js')
  return fn(...args)
}

export async function runEchoAsk(
  ...args: Parameters<typeof EchoCommands.runEchoAsk>
): ReturnType<typeof EchoCommands.runEchoAsk> {
  const { runEchoAsk: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runEchoBind(
  ...args: Parameters<typeof EchoCommands.runEchoBind>
): ReturnType<typeof EchoCommands.runEchoBind> {
  const { runEchoBind: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runEchoCommand(
  ...args: Parameters<typeof EchoCommands.runEchoCommand>
): ReturnType<typeof EchoCommands.runEchoCommand> {
  const { runEchoCommand: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runEchoDevices(
  ...args: Parameters<typeof EchoCommands.runEchoDevices>
): ReturnType<typeof EchoCommands.runEchoDevices> {
  const { runEchoDevices: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runEchoSetup(
  ...args: Parameters<typeof EchoCommands.runEchoSetup>
): ReturnType<typeof EchoCommands.runEchoSetup> {
  const { runEchoSetup: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runEchoSpeak(
  ...args: Parameters<typeof EchoCommands.runEchoSpeak>
): ReturnType<typeof EchoCommands.runEchoSpeak> {
  const { runEchoSpeak: fn } = await import('./commands/echo.js')
  return fn(...args)
}

export async function runSkillAuth(
  ...args: Parameters<typeof SkillCommands.runSkillAuth>
): ReturnType<typeof SkillCommands.runSkillAuth> {
  const { runSkillAuth: fn } = await import('./commands/skill.js')
  return fn(...args)
}

export async function runSkillConfigure(
  ...args: Parameters<typeof SkillCommands.runSkillConfigure>
): ReturnType<typeof SkillCommands.runSkillConfigure> {
  const { runSkillConfigure: fn } = await import('./commands/skill.js')
  return fn(...args)
}

export async function runSkillDeploy(
  ...args: Parameters<typeof SkillCommands.runSkillDeploy>
): ReturnType<typeof SkillCommands.runSkillDeploy> {
  const { runSkillDeploy: fn } = await import('./commands/skill.js')
  return fn(...args)
}

export async function runSkillList(
  ...args: Parameters<typeof SkillCommands.runSkillList>
): ReturnType<typeof SkillCommands.runSkillList> {
  const { runSkillList: fn } = await import('./commands/skill.js')
  return fn(...args)
}

export async function runSkillStatus(
  ...args: Parameters<typeof SkillCommands.runSkillStatus>
): ReturnType<typeof SkillCommands.runSkillStatus> {
  const { runSkillStatus: fn } = await import('./commands/skill.js')
  return fn(...args)
}

export async function runSetupStatus(
  ...args: Parameters<typeof SetupStatusCommands.runSetupStatus>
): ReturnType<typeof SetupStatusCommands.runSetupStatus> {
  const { runSetupStatus: fn } = await import('./commands/setup-status.js')
  return fn(...args)
}

export async function runSetupInit(
  ...args: Parameters<typeof SetupInitCommands.runSetupInit>
): ReturnType<typeof SetupInitCommands.runSetupInit> {
  const { runSetupInit: fn } = await import('./commands/setup-init.js')
  return fn(...args)
}

export async function runSetupPair(
  ...args: Parameters<typeof SetupPairCommands.runSetupPair>
): ReturnType<typeof SetupPairCommands.runSetupPair> {
  const { runSetupPair: fn } = await import('./commands/setup-pair.js')
  return fn(...args)
}

export type { SkillListCommandOptions } from './commands/skill.js'
