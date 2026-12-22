#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Command } from 'commander'
import { runStart } from './commands/start.js'
import { runDoctor } from './commands/doctor.js'
import {
  runAgentsAdd,
  runAgentsConfigure,
  runAgentsDefault,
  runAgentsList,
  runAgentsRemove,
  type AgentCommandOptions,
} from './commands/agents.js'
import {
  runWorkspacesAdd,
  runWorkspacesConfigure,
  runWorkspacesDefault,
  runWorkspacesList,
  runWorkspacesRemove,
  type WorkspaceCommandOptions,
} from './commands/workspaces.js'
import {
  runLocalesDefault,
  runLocalesDisable,
  runLocalesEnable,
  runLocalesList,
} from './commands/locales.js'
import {
  runSecurityMode,
  runSecurityPin,
  runSecurityShow,
} from './commands/security.js'
import {
  runInvocationReset,
  runInvocationSet,
  runInvocationShow,
} from './commands/invocation.js'
import { runConfigPath, runConfigShow } from './commands/config.js'
import {
  runEchoAsk,
  runEchoBind,
  runEchoCommand,
  runEchoDevices,
  runEchoSetup,
  runEchoSpeak,
} from './commands/echo.js'
import {
  runSkillAuth,
  runSkillDeploy,
  runSkillStatus,
  type SkillCommandOptions,
  type SkillDeployCommandOptions,
} from './commands/skill.js'
import { runSetup, type SetupCommandOptions } from './commands/setup.js'
import type { GlobalCliOptions } from './commands/common.js'
import { suppressSqliteExperimentalWarning } from './node-warnings.js'

suppressSqliteExperimentalWarning()

export const CLI_VERSION = '0.1.0'

interface StartCliOptions {
  port?: string
  localPort?: string
}

interface DoctorCliOptions {
  json?: boolean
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

function parseIntOption(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

function globalOptions(program: Command): GlobalCliOptions {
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

  program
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
    .action(async (options: SetupCommandOptions) => {
      process.exitCode = await runSetup({
        ...globalOptions(program),
        ...options,
      })
    })

  program
    .command('start')
    .description('Start the Alexa webhook and loopback admin API')
    .option('--port <n>', 'public webhook port')
    .option('--local-port <n>', 'local admin API port')
    .action(async (options: StartCliOptions) => {
      const port = parseIntOption(options.port)
      const localPort = parseIntOption(options.localPort)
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
    .option('--json', 'print a JSON report')
    .action(async (options: DoctorCliOptions) => {
      const global = globalOptions(program)
      process.exitCode = await runDoctor({
        ...(global.config !== undefined ? { configPath: global.config } : {}),
        json: options.json === true || program.opts().json === true,
      })
    })

  const agents = program.command('agents').description('Manage agents')
  agents
    .command('list')
    .description('List configured agents')
    .action(async () => {
      process.exitCode = await runAgentsList(globalOptions(program))
    })
  addAgentOptions(
    agents
      .command('add')
      .description('Add an agent interactively or from flags')
      .argument('[driver]', 'driver kind'),
  ).action(async (driver: string | undefined, options: AgentCommandOptions) => {
    process.exitCode = await runAgentsAdd({
      ...globalOptions(program),
      ...options,
      ...(driver !== undefined ? { driver } : {}),
    })
  })
  addAgentOptions(
    agents
      .command('configure')
      .description('Configure an existing agent')
      .argument('<agentId>'),
  ).action(async (agentId: string, options: AgentCommandOptions) => {
    process.exitCode = await runAgentsConfigure(agentId, {
      ...globalOptions(program),
      ...options,
    })
  })
  agents
    .command('remove')
    .description('Remove an agent')
    .argument('<agentId>')
    .action(async (agentId: string) => {
      process.exitCode = await runAgentsRemove(agentId, globalOptions(program))
    })
  agents
    .command('default')
    .description('Set the default agent')
    .argument('<agentId>')
    .action(async (agentId: string) => {
      process.exitCode = await runAgentsDefault(agentId, globalOptions(program))
    })

  const workspaces = program
    .command('workspaces')
    .description('Manage workspaces')
  workspaces
    .command('list')
    .description('List configured workspaces')
    .action(async () => {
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
      options: WorkspaceCommandOptions,
    ) => {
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
  ).action(async (workspaceId: string, options: WorkspaceCommandOptions) => {
    process.exitCode = await runWorkspacesConfigure(workspaceId, {
      ...globalOptions(program),
      ...options,
    })
  })
  workspaces
    .command('remove')
    .description('Remove a workspace')
    .argument('<workspaceId>')
    .action(async (workspaceId: string) => {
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
      process.exitCode = await runLocalesList(globalOptions(program))
    })
  locales
    .command('enable')
    .description('Enable a locale and regenerate the skill package')
    .argument('<locale>')
    .action(async (locale: string) => {
      process.exitCode = await runLocalesEnable(locale, globalOptions(program))
    })
  locales
    .command('disable')
    .description('Disable a locale and regenerate the skill package')
    .argument('<locale>')
    .option('--default <locale>', 'replacement default locale')
    .action(async (locale: string, options: LocaleCliOptions) => {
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
      process.exitCode = await runLocalesDefault(locale, globalOptions(program))
    })

  const security = program
    .command('security')
    .description('Show and change security settings')
  security
    .command('show')
    .description('Show resolved security modes and their source')
    .action(async () => {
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
      process.exitCode = await runSecurityPin({
        ...globalOptions(program),
        ...options,
      })
    })

  const invocation = program
    .command('invocation')
    .description('Manage invocation names')
  invocation
    .command('show')
    .description('Show invocation names for enabled locales')
    .action(async () => {
      process.exitCode = await runInvocationShow(globalOptions(program))
    })
  invocation
    .command('set')
    .description('Set an invocation name override')
    .option('--locale <locale>', 'locale')
    .argument('<phrase...>', 'invocation phrase')
    .action(async (phrase: string[], options: InvocationCliOptions) => {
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
      process.exitCode = await runConfigPath(globalOptions(program))
    })
  config
    .command('show')
    .description('Print the redacted effective configuration')
    .action(async () => {
      process.exitCode = await runConfigShow(globalOptions(program))
    })

  const echo = program
    .command('echo')
    .description('Control Echo devices through alexacli')
  echo
    .command('devices')
    .description('List discovered Echo devices')
    .option('--json', 'print a JSON result')
    .action(async (options: { json?: boolean }) => {
      process.exitCode = await runEchoDevices({
        ...globalOptions(program),
        ...(options.json === true ? { json: true } : {}),
      })
    })
  echo
    .command('speak')
    .description('Speak text on an Echo device')
    .argument('<text...>', 'text to speak')
    .option('-d, --device <name>', 'target Echo device')
    .option('--announce', 'announce on all Echo devices')
    .option('--json', 'print a JSON result')
    .action(
      async (
        text: string[],
        options: { device?: string; announce?: boolean; json?: boolean },
      ) => {
        process.exitCode = await runEchoSpeak({
          ...globalOptions(program),
          ...options,
          ...(options.json === true ? { json: true } : {}),
          text: text.join(' '),
        })
      },
    )
  echo
    .command('command')
    .description('Send a natural-language command to Alexa')
    .argument('<text...>', 'command to send')
    .option('-d, --device <name>', 'target Echo device')
    .option('--json', 'print a JSON result')
    .action(
      async (text: string[], options: { device?: string; json?: boolean }) => {
        process.exitCode = await runEchoCommand({
          ...globalOptions(program),
          ...options,
          ...(options.json === true ? { json: true } : {}),
          text: text.join(' '),
        })
      },
    )
  echo
    .command('ask')
    .description('Ask Alexa a question and print the response')
    .argument('<text...>', 'question to ask')
    .option('-d, --device <name>', 'target Echo device')
    .option('--json', 'print a JSON result')
    .action(
      async (text: string[], options: { device?: string; json?: boolean }) => {
        process.exitCode = await runEchoAsk({
          ...globalOptions(program),
          ...options,
          ...(options.json === true ? { json: true } : {}),
          text: text.join(' '),
        })
      },
    )
  echo
    .command('bind')
    .description('Bind an observed Ask device id to an Echo')
    .option('-d, --device <name>', 'Echo friendly name')
    .option('--ask-device-id <id>', 'Ask device id to bind')
    .action(async (options: { device?: string; askDeviceId?: string }) => {
      process.exitCode = await runEchoBind({
        ...globalOptions(program),
        ...options,
      })
    })
  echo
    .command('setup')
    .description('Configure Echo outbound announcements and reverse control')
    .option('--binary <path>', 'alexacli executable')
    .action(async (options: { binary?: string }) => {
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
    .action(async (options: SkillCommandOptions) => {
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
    .action(async (options: SkillDeployCommandOptions) => {
      process.exitCode = await runSkillDeploy({
        ...globalOptions(program),
        ...options,
      })
    })
  skill
    .command('status')
    .description('Compare the remote development skill with local settings')
    .option('--profile <name>', 'ask-cli profile')
    .option('--binary <path>', 'ask executable')
    .action(async (options: SkillCommandOptions) => {
      process.exitCode = await runSkillStatus({
        ...globalOptions(program),
        ...options,
      })
    })

  return program
}

export async function main(
  argv: readonly string[] = process.argv,
): Promise<number> {
  const program = buildProgram()
  await program.parseAsync([...argv], { from: 'node' })
  return typeof process.exitCode === 'number' ? process.exitCode : 0
}

function invokedDirectly(): boolean {
  const scriptPath = process.argv[1]
  if (scriptPath === undefined) {
    return false
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(scriptPath)).href
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  void main().catch((error: unknown) => {
    console.error((error as Error).message)
    process.exitCode = 1
  })
}

export { runSetup } from './commands/setup.js'
export { runStart } from './commands/start.js'
export { runDoctor, diagnose } from './commands/doctor.js'
export {
  runAgentsAdd,
  runAgentsConfigure,
  runAgentsDefault,
  runAgentsList,
  runAgentsRemove,
} from './commands/agents.js'
export {
  runWorkspacesAdd,
  runWorkspacesConfigure,
  runWorkspacesDefault,
  runWorkspacesList,
  runWorkspacesRemove,
} from './commands/workspaces.js'
export {
  runLocalesDefault,
  runLocalesDisable,
  runLocalesEnable,
  runLocalesList,
} from './commands/locales.js'
export {
  runSecurityMode,
  runSecurityPin,
  runSecurityShow,
} from './commands/security.js'
export {
  runInvocationReset,
  runInvocationSet,
  runInvocationShow,
} from './commands/invocation.js'
export { runConfigPath, runConfigShow } from './commands/config.js'
export {
  runEchoAsk,
  runEchoBind,
  runEchoCommand,
  runEchoDevices,
  runEchoSetup,
  runEchoSpeak,
} from './commands/echo.js'
export {
  runSkillAuth,
  runSkillDeploy,
  runSkillStatus,
} from './commands/skill.js'
