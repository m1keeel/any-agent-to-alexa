import { existsSync } from 'node:fs'
import {
  AlexacliOutboundProvider,
  AlexacliProviderError,
  ConfigError,
  SqliteStore,
  type AlexaOutboundProvider,
  type BridgeConfig,
  type EchoDevice,
} from '@any-agent-alexa/core'
import { isExecutableAvailable } from '@any-agent-alexa/drivers'
import { isEditableState, loadEditableState } from '../config/editable-state.js'
import { cloneRecord } from '../setup/planner.js'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  formatAataCommand,
  runEditableMutation,
  type CommandContext,
  type CommandOptions,
} from './common.js'
import { promptEchoOnboarding, setEchoConfig } from '../setup/echo.js'

export interface EchoDevicesOptions extends CommandOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  provider?: AlexaOutboundProvider
}

export interface EchoSetupOptions extends CommandOptions {
  binary?: string
  device?: string
  announce?: boolean
  proactive?: boolean
  disable?: boolean
  /** Test/embedding hooks for offline Echo setup. */
  provider?: AlexaOutboundProvider
  isAvailable?: (binary: string, env: NodeJS.ProcessEnv) => boolean
  env?: NodeJS.ProcessEnv
}

export interface EchoSpeakOptions extends CommandOptions {
  text: string
  device?: string
  announce?: boolean
  provider?: AlexaOutboundProvider
}

export interface EchoCommandInvokeOptions extends CommandOptions {
  text: string
  device?: string
  provider?: AlexaOutboundProvider
}

export interface EchoBindOptions extends CommandOptions {
  device?: string
  askDeviceId?: string
  env?: NodeJS.ProcessEnv
  provider?: AlexaOutboundProvider
}

interface EchoServiceConfig {
  raw: Record<string, unknown>
  config: BridgeConfig
  sha256: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function streamsAreInteractive(options: CommandOptions): boolean {
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  return stdin.isTTY === true && stdout.isTTY === true && stderr.isTTY === true
}

function loadEchoConfig(ctx: CommandContext): EchoServiceConfig {
  const { loaded, config } = ctx.store.loadValidated()
  return { raw: loaded.raw, config, sha256: loaded.sha256 }
}

function providerFor(
  config: BridgeConfig,
  options: { env?: NodeJS.ProcessEnv; provider?: AlexaOutboundProvider } = {},
): AlexaOutboundProvider {
  if (options.provider !== undefined) {
    return options.provider
  }
  return new AlexacliOutboundProvider({
    binary: config.outbound.alexa.binary,
    timeoutMs: config.outbound.alexa.timeoutMs,
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}

function echoError(ctx: CommandContext, error: unknown): number {
  if (error instanceof ConfigError) {
    return emitResult(ctx.io, errorFromUnknown(ctx.paths, error), {
      json: ctx.options.json === true,
      nonInteractive: !ctx.interactive,
    })
  }
  const code =
    error instanceof AlexacliProviderError ? error.code : 'ECHO_ERROR'
  return emitResult(
    ctx.io,
    {
      status: 'error',
      actions: [],
      changed: false,
      configPath: ctx.paths.configPath,
      error: { code, message: (error as Error).message },
    },
    { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
  )
}

function deviceSummary(
  device: EchoDevice,
  defaultDevice: string | undefined,
  deviceMap: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const boundAskDeviceIds = Object.entries(deviceMap)
    .filter(([, name]) => name === device.name)
    .map(([askDeviceId]) => askDeviceId)
  return {
    name: device.name,
    ...(device.serialNumber !== undefined
      ? { serialNumber: device.serialNumber }
      : {}),
    ...(device.deviceType !== undefined
      ? { deviceType: device.deviceType }
      : {}),
    ...(device.online !== undefined ? { online: device.online } : {}),
    isDefault: defaultDevice === device.name,
    boundAskDeviceIds,
  }
}

function humanDeviceLines(
  summaries: ReadonlyArray<Record<string, unknown>>,
): string[] {
  if (summaries.length === 0) {
    return ['No Echo devices were returned by alexacli.']
  }
  return summaries.map((summary) => {
    const flags: string[] = []
    if (summary['isDefault'] === true) {
      flags.push('default')
    }
    const bound = summary['boundAskDeviceIds']
    if (Array.isArray(bound) && bound.length > 0) {
      flags.push(`bound to ${bound.length} Ask device id(s)`)
    }
    const suffix = flags.length > 0 ? ` (${flags.join(', ')})` : ''
    return `${String(summary['name'])}${suffix}`
  })
}

function findDevice(
  devices: readonly EchoDevice[],
  name: string,
): EchoDevice | undefined {
  const normalized = name.trim().toLowerCase()
  return devices.find((device) => device.name.toLowerCase() === normalized)
}

function shortDeviceId(deviceId: string): string {
  return deviceId.length <= 12 ? deviceId : `…${deviceId.slice(-12)}`
}

export async function runEchoDevices(
  options: EchoDevicesOptions = {},
): Promise<number> {
  const ctx = createCommandContext(options)
  try {
    const state = loadEditableState(ctx)
    let binary: string
    let timeoutMs: number
    let defaultDevice: string | undefined
    let deviceMap: Readonly<Record<string, string>>
    if (!isEditableState(state)) {
      if (state.error?.code !== 'CONFIG_OR_SETUP_REQUIRED') {
        return emitResult(ctx.io, state, {
          json: ctx.options.json === true,
          nonInteractive: !ctx.interactive,
        })
      }
      binary = options.binary?.trim() || 'alexacli'
      timeoutMs = 15000
      defaultDevice = undefined
      deviceMap = {}
    } else {
      const { config } = state
      binary = options.binary?.trim() || config.outbound.alexa.binary
      timeoutMs = config.outbound.alexa.timeoutMs
      defaultDevice = config.outbound.alexa.defaultDevice
      deviceMap = config.outbound.alexa.deviceMap
    }
    const provider =
      options.provider ??
      new AlexacliOutboundProvider({
        binary,
        timeoutMs,
        ...(options.env !== undefined ? { env: options.env } : {}),
      })
    const devices = await provider.listDevices()
    const summaries = devices.map((device) =>
      deviceSummary(device, defaultDevice, deviceMap),
    )
    return emitResult(
      ctx.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        data: { devices: summaries },
      },
      {
        json: ctx.options.json === true,
        humanLines: humanDeviceLines(summaries),
        nonInteractive: !ctx.interactive,
      },
    )
  } catch (error) {
    return echoError(ctx, error)
  }
}

export async function runEchoSpeak(options: EchoSpeakOptions): Promise<number> {
  const ctx = createCommandContext(options)
  const text = options.text.trim()
  if (text === '') {
    return emitResult(
      ctx.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        error: {
          code: 'ECHO_TEXT_REQUIRED',
          message: 'Provide the text to speak.',
        },
      },
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
    )
  }

  try {
    const { config } = loadEchoConfig(ctx)
    const announce = options.announce === true
    const device = announce
      ? undefined
      : options.device?.trim() || config.outbound.alexa.defaultDevice
    if (!announce && (device === undefined || device === '')) {
      return emitResult(
        ctx.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: ctx.paths.configPath,
          error: {
            code: 'ECHO_DEVICE_REQUIRED',
            message:
              'Pass --device <name>, configure outbound.alexa.defaultDevice, or use --announce.',
          },
        },
        { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
      )
    }

    if (ctx.options.dryRun === true) {
      return emitResult(
        ctx.io,
        {
          status: 'planned',
          actions: [
            announce
              ? 'Announce text on all Echo devices'
              : `Speak text on ${device ?? ''}`,
          ],
          changed: false,
          configPath: ctx.paths.configPath,
          data: {
            planned: true,
            text,
            announce,
            device: announce ? null : (device ?? null),
          },
        },
        {
          json: ctx.options.json === true,
          humanLines: [
            announce
              ? 'Plan: announce text on all Echo devices.'
              : `Plan: speak text on ${device ?? ''}.`,
          ],
          nonInteractive: !ctx.interactive,
        },
      )
    }

    await providerFor(config, options).speak(
      announce ? { text, announce: true } : { text, device: device ?? '' },
    )
    return emitResult(
      ctx.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        data: {
          ok: true,
          text,
          announce,
          device: announce ? null : (device ?? null),
        },
      },
      {
        json: ctx.options.json === true,
        humanLines: [
          announce
            ? 'Announced on all Echo devices.'
            : `Spoke on ${device ?? ''}.`,
        ],
        nonInteractive: !ctx.interactive,
      },
    )
  } catch (error) {
    return echoError(ctx, error)
  }
}

export async function runEchoCommand(
  options: EchoCommandInvokeOptions,
): Promise<number> {
  const ctx = createCommandContext(options)
  const text = options.text.trim()
  if (text === '') {
    return emitResult(
      ctx.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        error: {
          code: 'ECHO_TEXT_REQUIRED',
          message: 'Provide the command to send.',
        },
      },
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
    )
  }

  try {
    const { config } = loadEchoConfig(ctx)
    const device = options.device?.trim() || config.outbound.alexa.defaultDevice
    if (ctx.options.dryRun === true) {
      return emitResult(
        ctx.io,
        {
          status: 'planned',
          actions: [
            device !== undefined && device !== ''
              ? `Send command to ${device}`
              : 'Send command to Alexa',
          ],
          changed: false,
          configPath: ctx.paths.configPath,
          data: { planned: true, text, device: device ?? null },
        },
        {
          json: ctx.options.json === true,
          humanLines: [
            device !== undefined && device !== ''
              ? `Plan: send command to ${device}.`
              : 'Plan: send command to Alexa.',
          ],
          nonInteractive: !ctx.interactive,
        },
      )
    }
    await providerFor(config, options).command({
      text,
      ...(device !== undefined && device !== '' ? { device } : {}),
    })
    return emitResult(
      ctx.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        data: { ok: true, text, device: device ?? null },
      },
      {
        json: ctx.options.json === true,
        humanLines: [
          device !== undefined && device !== ''
            ? `Sent command to ${device}.`
            : 'Sent command to Alexa.',
        ],
        nonInteractive: !ctx.interactive,
      },
    )
  } catch (error) {
    return echoError(ctx, error)
  }
}

export async function runEchoAsk(
  options: EchoCommandInvokeOptions,
): Promise<number> {
  const ctx = createCommandContext(options)
  const text = options.text.trim()
  if (text === '') {
    return emitResult(
      ctx.io,
      {
        status: 'error',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        error: {
          code: 'ECHO_TEXT_REQUIRED',
          message: 'Provide the question to ask.',
        },
      },
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
    )
  }

  try {
    const { config } = loadEchoConfig(ctx)
    const device = options.device?.trim() || config.outbound.alexa.defaultDevice
    if (ctx.options.dryRun === true) {
      return emitResult(
        ctx.io,
        {
          status: 'planned',
          actions: [
            device !== undefined && device !== ''
              ? `Ask question on ${device}`
              : 'Ask Alexa a question',
          ],
          changed: false,
          configPath: ctx.paths.configPath,
          data: { planned: true, text, device: device ?? null },
        },
        {
          json: ctx.options.json === true,
          humanLines: [
            device !== undefined && device !== ''
              ? `Plan: ask a question on ${device}.`
              : 'Plan: ask Alexa a question.',
          ],
          nonInteractive: !ctx.interactive,
        },
      )
    }
    const result = await providerFor(config, options).ask({
      text,
      ...(device !== undefined && device !== '' ? { device } : {}),
    })
    return emitResult(
      ctx.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: ctx.paths.configPath,
        data: {
          responseText: result.responseText,
          device: device ?? null,
        },
      },
      {
        json: ctx.options.json === true,
        humanLines: [
          result.responseText === ''
            ? 'Alexa returned no response text.'
            : result.responseText,
        ],
        nonInteractive: !ctx.interactive,
      },
    )
  } catch (error) {
    return echoError(ctx, error)
  }
}

function applyEchoDisable(draft: Record<string, unknown>): void {
  const outbound = record(draft['outbound'])
  const alexa = record(outbound['alexa'])
  alexa['enabled'] = false
  outbound['alexa'] = alexa
  draft['outbound'] = outbound

  const notifications = record(draft['notifications'])
  const channels = Array.isArray(notifications['channels'])
    ? (notifications['channels'] as unknown[])
        .map((channel) => record(channel))
        .filter((channel) => channel['id'] !== 'echo-default')
    : []
  const hasOtherEnabled = channels.some(
    (channel) => channel['enabled'] !== false,
  )
  notifications['channels'] = channels
  if (!hasOtherEnabled) {
    notifications['enabled'] = false
  }
  draft['notifications'] = notifications
}

function echoSetupFlagsRequired(ctx: CommandContext): number {
  return emitResult(
    ctx.io,
    {
      status: 'error',
      actions: [],
      changed: false,
      configPath: ctx.paths.configPath,
      error: {
        code: 'ECHO_SETUP_FLAGS_REQUIRED',
        message:
          'Non-interactive Echo setup requires --device <name>, --announce, or --disable.',
      },
      nextSteps: [
        'Use --device "<name>" or --announce to enable Echo outbound, or --disable to turn it off.',
      ],
    },
    { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
  )
}

export async function runEchoSetup(
  options: EchoSetupOptions = {},
): Promise<number> {
  const interactive =
    options.dryRun === true
      ? false
      : (options.interactive ??
        (options.json === true ? false : streamsAreInteractive(options)))
  const ctx = createCommandContext({ ...options, interactive })
  try {
    const state = loadEditableState(ctx)
    if (!isEditableState(state)) {
      return emitResult(ctx.io, state, {
        json: ctx.options.json === true,
        nonInteractive: !ctx.interactive,
      })
    }
    const modeFlagsPassed =
      options.device !== undefined ||
      options.announce === true ||
      options.disable === true ||
      options.proactive !== undefined
    if (ctx.interactive && ctx.prompt !== null && !modeFlagsPassed) {
      const prompt = ctx.prompt
      const candidate = cloneRecord(state.raw)
      const binary =
        options.binary?.trim() || state.config.outbound.alexa.binary
      const echo = await promptEchoOnboarding({
        prompt,
        draft: candidate,
        binary,
        skipOptInConfirm: true,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.provider !== undefined
          ? { provider: options.provider }
          : {}),
        ...(options.isAvailable !== undefined
          ? { isAvailable: options.isAvailable }
          : {}),
      })
      if (!echo.configured) {
        if (echo.warning !== undefined) {
          return emitResult(
            ctx.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: ctx.paths.configPath,
              error: { code: 'ECHO_SETUP_SKIPPED', message: echo.warning },
            },
            { json: ctx.options.json === true, nonInteractive: false },
          )
        }
        return emitResult(
          ctx.io,
          {
            status: 'cancelled',
            actions: [],
            changed: false,
            configPath: ctx.paths.configPath,
          },
          {
            json: ctx.options.json === true,
            humanLines: ['Cancelled. No changes were made.'],
          },
        )
      }
      return await runEditableMutation({
        ctx,
        target: state,
        candidateRaw: candidate,
        planLines: [
          'Configure Echo outbound announcements and reverse control.',
        ],
        humanLines: ['Echo settings updated.'],
        nextSteps: [
          `Restart '${formatAataCommand('start', ctx.paths.configPath)}' for Echo settings to take effect.`,
        ],
        setupNextSteps: ['Echo settings were updated in setup.json.'],
        requireConfirmation: ctx.interactive,
        successStatus: 'updated',
      })
    }

    const deviceName = options.device?.trim()
    if (
      options.disable === true &&
      (options.device !== undefined || options.announce === true)
    ) {
      throw new ConfigError(
        'ECHO_MODE_CONFLICT',
        '--disable cannot be combined with --device or --announce.',
      )
    }
    if (options.device !== undefined && options.announce === true) {
      throw new ConfigError(
        'ECHO_MODE_CONFLICT',
        '--device cannot be combined with --announce.',
      )
    }
    if (
      options.disable !== true &&
      options.announce !== true &&
      (deviceName === undefined || deviceName === '')
    ) {
      return echoSetupFlagsRequired(ctx)
    }

    const candidate = cloneRecord(state.raw)
    let planLine: string
    let humanLine: string
    if (options.disable === true) {
      applyEchoDisable(candidate)
      planLine =
        'Disable Echo outbound and the echo-default notification channel.'
      humanLine = 'Echo outbound disabled.'
    } else {
      const binary =
        options.binary?.trim() || state.config.outbound.alexa.binary
      const env = options.env ?? process.env
      const isAvailable = options.isAvailable ?? isExecutableAvailable
      if (!isAvailable(binary, env)) {
        return emitResult(
          ctx.io,
          {
            status: 'error',
            actions: [],
            changed: false,
            configPath: ctx.paths.configPath,
            error: {
              code: 'ALEXACLI_NOT_FOUND',
              message: `alexacli binary "${binary}" was not found. Install alexacli (brew install buddyh/tap/alexacli) or pass --binary <path>.`,
            },
            nextSteps: [
              'Install alexacli and run "alexacli auth" yourself, then re-run this command.',
            ],
          },
          {
            json: ctx.options.json === true,
            nonInteractive: !ctx.interactive,
          },
        )
      }
      let devices: EchoDevice[] = []
      if (ctx.options.dryRun !== true) {
        const provider =
          options.provider ??
          new AlexacliOutboundProvider({
            binary,
            timeoutMs: state.config.outbound.alexa.timeoutMs,
            env,
          })
        try {
          devices = await provider.listDevices()
        } catch (error) {
          if (
            error instanceof AlexacliProviderError &&
            error.code === 'ALEXACLI_AUTH_EXPIRED'
          ) {
            return emitResult(
              ctx.io,
              {
                status: 'error',
                actions: [],
                changed: false,
                configPath: ctx.paths.configPath,
                error: {
                  code: 'ALEXACLI_AUTH_EXPIRED',
                  message:
                    'alexacli authentication is missing or expired. Run "alexacli auth" in your terminal and retry.',
                },
                nextSteps: [
                  'Run "alexacli auth" yourself in a terminal/browser, then re-run this command.',
                ],
              },
              {
                json: ctx.options.json === true,
                nonInteractive: !ctx.interactive,
              },
            )
          }
          throw error
        }
      }
      if (options.announce === true) {
        setEchoConfig(candidate, {
          mode: 'announce',
          binary,
          proactiveNotifications: options.proactive !== false,
        })
        planLine = 'Enable Echo outbound announcements in announce mode.'
        humanLine = 'Echo outbound configured in announce mode.'
      } else {
        const selected =
          ctx.options.dryRun === true
            ? { name: deviceName ?? '' }
            : findDevice(devices, deviceName ?? '')
        if (selected === undefined) {
          return emitResult(
            ctx.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: ctx.paths.configPath,
              error: {
                code: 'ECHO_DEVICE_NOT_FOUND',
                message: `Echo device "${deviceName ?? ''}" was not returned by alexacli.`,
              },
              ...(devices.length > 0
                ? {
                    nextSteps: [
                      `Available devices: ${devices.map((device) => device.name).join(', ')}`,
                    ],
                  }
                : {}),
            },
            {
              json: ctx.options.json === true,
              nonInteractive: !ctx.interactive,
            },
          )
        }
        setEchoConfig(candidate, {
          mode: 'speak',
          device: selected.name,
          binary,
          proactiveNotifications: options.proactive !== false,
        })
        planLine = `Enable Echo outbound speaking on ${selected.name}.`
        humanLine = `Echo outbound configured for ${selected.name}.`
      }
    }

    return await runEditableMutation({
      ctx,
      target: state,
      candidateRaw: candidate,
      planLines: [planLine],
      humanLines: [humanLine],
      nextSteps: [
        `Restart '${formatAataCommand('start', ctx.paths.configPath)}' for Echo settings to take effect.`,
      ],
      setupNextSteps: ['Echo settings were updated in setup.json.'],
      requireConfirmation: ctx.interactive,
      successStatus: 'updated',
    })
  } catch (error) {
    return echoError(ctx, error)
  }
}

export async function runEchoBind(
  options: EchoBindOptions = {},
): Promise<number> {
  const ctx = createCommandContext(options)
  try {
    const state = loadEditableState(ctx)
    if (!isEditableState(state)) {
      return emitResult(ctx.io, state, {
        json: ctx.options.json === true,
        nonInteractive: !ctx.interactive,
      })
    }
    const { raw, config } = state
    let observedDeviceId = options.askDeviceId?.trim()
    if (observedDeviceId === undefined || observedDeviceId === '') {
      if (
        config.storage.dbPath !== ':memory:' &&
        existsSync(config.storage.dbPath)
      ) {
        const store = new SqliteStore(config.storage.dbPath, {
          recoverInterrupted: false,
        })
        try {
          observedDeviceId = store.getLastObservedDevice()?.deviceId
        } finally {
          store.close()
        }
      }
    }

    if (observedDeviceId === undefined || observedDeviceId === '') {
      return emitResult(
        ctx.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: ctx.paths.configPath,
          error: {
            code: 'ECHO_NO_OBSERVED_DEVICE',
            message:
              'No Alexa device id has been observed yet. Make a request from the Echo, or pass --ask-device-id.',
          },
          nextSteps: [
            'Start the bridge, ask the skill a question from the Echo you want to bind, then re-run aata echo bind.',
          ],
        },
        { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
      )
    }

    let selected: EchoDevice | undefined
    if (ctx.options.dryRun === true) {
      const deviceName = options.device?.trim()
      if (deviceName === undefined || deviceName === '') {
        return emitResult(
          ctx.io,
          {
            status: 'error',
            actions: [],
            changed: false,
            configPath: ctx.paths.configPath,
            error: {
              code: 'ECHO_DEVICE_REQUIRED',
              message: 'Pass --device <name> to choose the Echo to bind.',
            },
          },
          { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
        )
      }
      selected = { name: deviceName }
    } else {
      const devices = await providerFor(config, options).listDevices()
      if (options.device !== undefined && options.device.trim() !== '') {
        selected = findDevice(devices, options.device)
        if (selected === undefined) {
          return emitResult(
            ctx.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: ctx.paths.configPath,
              error: {
                code: 'ECHO_DEVICE_NOT_FOUND',
                message: `Echo device "${options.device}" was not returned by alexacli.`,
              },
              ...(devices.length > 0
                ? {
                    nextSteps: [
                      `Available devices: ${devices.map((d) => d.name).join(', ')}`,
                    ],
                  }
                : {}),
            },
            {
              json: ctx.options.json === true,
              nonInteractive: !ctx.interactive,
            },
          )
        }
      } else if (ctx.prompt !== null && ctx.interactive) {
        if (devices.length === 0) {
          return emitResult(
            ctx.io,
            {
              status: 'error',
              actions: [],
              changed: false,
              configPath: ctx.paths.configPath,
              error: {
                code: 'ECHO_NO_DEVICES',
                message: 'alexacli returned no Echo devices to bind.',
              },
            },
            { json: ctx.options.json === true, nonInteractive: false },
          )
        }
        ctx.prompt.log.message(
          `Binding Ask device ${shortDeviceId(observedDeviceId)} to an Echo.`,
        )
        const choice = await ctx.prompt.select({
          message: 'Select the Echo to bind',
          options: devices.map((device) => ({
            value: device.name,
            label: device.name,
          })),
        })
        if (choice === null) {
          return emitResult(
            ctx.io,
            {
              status: 'cancelled',
              actions: [],
              changed: false,
              configPath: ctx.paths.configPath,
            },
            {
              json: ctx.options.json === true,
              humanLines: ['Cancelled. No changes were made.'],
            },
          )
        }
        selected = findDevice(devices, choice)
      }
    }

    if (selected === undefined) {
      return emitResult(
        ctx.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: ctx.paths.configPath,
          error: {
            code: 'ECHO_DEVICE_REQUIRED',
            message: 'Pass --device <name> to choose the Echo to bind.',
          },
        },
        { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
      )
    }

    const candidate = cloneRecord(raw)
    const outbound = record(candidate['outbound'])
    const alexa = record(outbound['alexa'])
    const deviceMap = record(alexa['deviceMap'])
    deviceMap[observedDeviceId] = selected.name
    alexa['deviceMap'] = deviceMap
    outbound['alexa'] = alexa
    candidate['outbound'] = outbound

    return await runEditableMutation({
      ctx,
      target: state,
      candidateRaw: candidate,
      planLines: [
        `Bind Ask device ${shortDeviceId(observedDeviceId)} to ${selected.name}.`,
      ],
      humanLines: [
        `Bound Ask device ${shortDeviceId(observedDeviceId)} to ${selected.name}.`,
      ],
      nextSteps: [
        `Restart '${formatAataCommand('start', ctx.paths.configPath)}' for the device binding to take effect.`,
      ],
      setupNextSteps: ['The device binding was updated in setup.json.'],
      successStatus: 'updated',
    })
  } catch (error) {
    return echoError(ctx, error)
  }
}
