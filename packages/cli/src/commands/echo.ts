import { existsSync } from 'node:fs'
import {
  AlexacliOutboundProvider,
  AlexacliProviderError,
  ConfigError,
  SqliteStore,
  type BridgeConfig,
  type EchoDevice,
} from '@any-agent-alexa/core'
import {
  createCommandContext,
  emitResult,
  errorFromUnknown,
  savePlanForCandidate,
  runMutation,
  type CommandContext,
  type CommandOptions,
} from './common.js'
import { promptEchoOnboarding } from '../setup/echo.js'

export type EchoDevicesOptions = CommandOptions

export interface EchoSetupOptions extends CommandOptions {
  binary?: string
}

export interface EchoSpeakOptions extends CommandOptions {
  text: string
  device?: string
  announce?: boolean
}

export interface EchoCommandInvokeOptions extends CommandOptions {
  text: string
  device?: string
}

export interface EchoBindOptions extends CommandOptions {
  device?: string
  askDeviceId?: string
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

function providerFor(config: BridgeConfig): AlexacliOutboundProvider {
  return new AlexacliOutboundProvider({
    binary: config.outbound.alexa.binary,
    timeoutMs: config.outbound.alexa.timeoutMs,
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
  config: BridgeConfig,
): Record<string, unknown> {
  const boundAskDeviceIds = Object.entries(config.outbound.alexa.deviceMap)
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
    isDefault: config.outbound.alexa.defaultDevice === device.name,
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
    const { config } = loadEchoConfig(ctx)
    const devices = await providerFor(config).listDevices()
    const summaries = devices.map((device) => deviceSummary(device, config))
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

    await providerFor(config).speak(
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
    await providerFor(config).command({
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
    const result = await providerFor(config).ask({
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

export async function runEchoSetup(
  options: EchoSetupOptions = {},
): Promise<number> {
  const interactive =
    options.interactive ??
    (options.json === true ? false : streamsAreInteractive(options))
  const ctx = createCommandContext({ ...options, interactive })
  try {
    const { raw, sha256 } = loadEchoConfig(ctx)
    const prompt = ctx.prompt
    if (!ctx.interactive || prompt === null) {
      return emitResult(
        ctx.io,
        {
          status: 'error',
          actions: [],
          changed: false,
          configPath: ctx.paths.configPath,
          error: {
            code: 'ECHO_SETUP_INTERACTIVE_REQUIRED',
            message:
              'Echo setup is interactive. Run "aata echo setup" in a terminal (TTY).',
          },
        },
        { json: ctx.options.json === true, nonInteractive: true },
      )
    }
    const candidate = structuredClone(raw)
    const existingAlexa = record(record(candidate['outbound'])['alexa'])
    const binary =
      options.binary?.trim() ||
      (typeof existingAlexa['binary'] === 'string' &&
      existingAlexa['binary'] !== ''
        ? existingAlexa['binary']
        : undefined)
    const echo = await promptEchoOnboarding({
      prompt,
      draft: candidate,
      ...(binary !== undefined ? { binary } : {}),
      skipOptInConfirm: true,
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
    const transaction = savePlanForCandidate(ctx, candidate, {
      configBeforeSha256: sha256,
    })
    return await runMutation({
      ctx,
      candidateRaw: candidate,
      transaction: transaction.input,
      planLines: ['Configure Echo outbound announcements and reverse control.'],
      humanLines: ['Echo settings updated.'],
      nextSteps: ["Restart 'aata start' for Echo settings to take effect."],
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
    const { raw, config, sha256 } = loadEchoConfig(ctx)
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

    const devices = await providerFor(config).listDevices()
    let selected: EchoDevice | undefined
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
          { json: ctx.options.json === true, nonInteractive: !ctx.interactive },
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

    const candidate = structuredClone(raw)
    const outbound = record(candidate['outbound'])
    const alexa = record(outbound['alexa'])
    const deviceMap = record(alexa['deviceMap'])
    deviceMap[observedDeviceId] = selected.name
    alexa['deviceMap'] = deviceMap
    outbound['alexa'] = alexa
    candidate['outbound'] = outbound

    const transaction = savePlanForCandidate(ctx, candidate, {
      configBeforeSha256: sha256,
    })
    return await runMutation({
      ctx,
      candidateRaw: candidate,
      transaction: transaction.input,
      planLines: [
        `Bind Ask device ${shortDeviceId(observedDeviceId)} to ${selected.name}.`,
      ],
      humanLines: [
        `Bound Ask device ${shortDeviceId(observedDeviceId)} to ${selected.name}.`,
      ],
      nextSteps: [
        "Restart 'aata start' for the device binding to take effect.",
      ],
      successStatus: 'updated',
    })
  } catch (error) {
    return echoError(ctx, error)
  }
}
