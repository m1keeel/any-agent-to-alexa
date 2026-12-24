import { spawn } from 'node:child_process'
import type { AlexaOutboundProvider, EchoDevice } from '@any-agent-alexa/core'
import {
  AlexacliOutboundProvider,
  AlexacliProviderError,
} from '@any-agent-alexa/core'
import { isExecutableAvailable } from '@any-agent-alexa/drivers'
import type { PromptAdapter } from '../ui/clack.js'
import type { JsonRecord } from './planner.js'

export interface EchoOnboardingOptions {
  prompt: PromptAdapter
  draft: JsonRecord
  binary?: string
  env?: NodeJS.ProcessEnv
  isAvailable?: (binary: string, env: NodeJS.ProcessEnv) => boolean
  provider?: AlexaOutboundProvider
  runCommand?: (command: string, args: string[]) => Promise<number>
  skipOptInConfirm?: boolean
}

export interface EchoOnboardingResult {
  configured: boolean
  warning?: string
}

export interface EchoBindOptions {
  prompt: PromptAdapter
  draft: JsonRecord
  deviceId: string
  binary?: string
  env?: NodeJS.ProcessEnv
  isAvailable?: (binary: string, env: NodeJS.ProcessEnv) => boolean
  provider?: AlexaOutboundProvider
}

export interface EchoBindResult {
  bound: boolean
  warning?: string
}

const INSTALL_INSTRUCTIONS =
  'Install alexacli with "brew install buddyh/tap/alexacli" or "go install github.com/buddyh/alexa-cli/cmd/alexa@latest", then re-run aata setup.'

const ALEXACLI_AUTH_HINTS = [
  'Open http://127.0.0.1:8080 in a private/incognito browser window and ignore the initial "Error: Please open ... / null" line printed by alexa-cookie-cli.',
  'For non-US Amazon accounts, run `alexacli auth --country <ES|MX|...>` or pass an `Atnr|...` token directly via `alexacli auth <token>`.',
].join('\n')

const ECHO_WHY_ALEXACLI =
  'Alexa skills cannot push unsolicited messages after the 5-second synchronous budget expires; without alexacli, long tasks finish silently until you ask for the result.\nWith alexacli, your Echo can announce completed tasks and approval requests automatically, and agents can control Echo devices via `aata echo`.'

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function runForeground(command: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: 'inherit' })
    child.on('error', () => resolve(1))
    child.on('close', (code) => resolve(code ?? 1))
  })
}

function shortDeviceId(deviceId: string): string {
  return deviceId.length <= 12 ? deviceId : `…${deviceId.slice(-12)}`
}

export function setEchoConfig(
  draft: JsonRecord,
  options: {
    mode: 'speak' | 'announce'
    device?: string
    binary: string
    proactiveNotifications: boolean
  },
): void {
  const outbound = record(draft['outbound'])
  const alexa = record(outbound['alexa'])
  alexa['enabled'] = true
  alexa['provider'] = 'alexacli'
  alexa['binary'] = options.binary
  alexa['mode'] = options.mode
  if (options.device !== undefined) {
    alexa['defaultDevice'] = options.device
  } else {
    delete alexa['defaultDevice']
  }
  outbound['alexa'] = alexa
  draft['outbound'] = outbound

  const notifications = record(draft['notifications'])
  const channels = Array.isArray(notifications['channels'])
    ? (notifications['channels'] as unknown[])
        .map((channel) => record(channel))
        .filter((channel) => channel['id'] !== 'echo-default')
    : []
  if (options.proactiveNotifications) {
    channels.push({ id: 'echo-default', type: 'alexa-echo', enabled: true })
    notifications['enabled'] = true
  } else {
    const hasOtherEnabled = channels.some(
      (channel) => channel['enabled'] !== false,
    )
    if (!hasOtherEnabled) {
      notifications['enabled'] = false
    }
  }
  notifications['channels'] = channels
  draft['notifications'] = notifications
}

/**
 * Optional, fully degradable Echo onboarding. Any failure or cancellation
 * leaves the rest of setup untouched and never installs a binary or starts a
 * browser login without an explicit confirmation.
 */
export async function promptEchoOnboarding(
  options: EchoOnboardingOptions,
): Promise<EchoOnboardingResult> {
  const prompt = options.prompt
  const env = options.env ?? process.env
  const isAvailable =
    options.isAvailable ??
    ((binary, envValue) => isExecutableAvailable(binary, envValue))
  let binary = options.binary?.trim() || 'alexacli'

  if (options.skipOptInConfirm !== true) {
    const outboundAlexa = record(record(options.draft['outbound'])['alexa'])
    prompt.note(ECHO_WHY_ALEXACLI, 'Why alexacli?')
    const accepted = await prompt.confirm({
      message:
        'Enable proactive Echo announcements and reverse Echo control (`aata echo`)? (Optional, requires `alexacli`)',
      initialValue: outboundAlexa['enabled'] === true,
    })
    if (accepted !== true) {
      return { configured: false }
    }
  }

  if (!isAvailable(binary, env)) {
    if (!isAvailable('brew', env)) {
      return { configured: false, warning: INSTALL_INSTRUCTIONS }
    }
    const install = await prompt.confirm({
      message: 'alexacli is not installed. Install it with Homebrew now?',
      initialValue: false,
    })
    if (install === null) {
      return { configured: false }
    }
    if (install !== true) {
      return { configured: false, warning: INSTALL_INSTRUCTIONS }
    }
    const runCommand = options.runCommand ?? runForeground
    const code = await runCommand('brew', ['install', 'buddyh/tap/alexacli'])
    if (code !== 0) {
      return {
        configured: false,
        warning: `Homebrew could not install alexacli. ${INSTALL_INSTRUCTIONS}`,
      }
    }
    if (!isAvailable(binary, env)) {
      binary = 'alexacli'
      if (!isAvailable(binary, env)) {
        return {
          configured: false,
          warning: `alexacli is still not available on PATH. ${INSTALL_INSTRUCTIONS}`,
        }
      }
    }
  }

  const provider =
    options.provider ??
    new AlexacliOutboundProvider({ binary, timeoutMs: 15000, env })
  const runCommand = options.runCommand ?? runForeground
  let authAttempted = false

  const authenticateAlexacli = async (): Promise<{
    ok: boolean
    warning?: string
  }> => {
    if (authAttempted) {
      return {
        ok: false,
        warning: 'Echo onboarding skipped: alexacli is not authenticated.',
      }
    }
    authAttempted = true
    const authenticate = await prompt.confirm({
      message:
        'alexacli authentication is missing or expired. Run `alexacli auth` now?',
      initialValue: true,
    })
    if (authenticate === null) {
      return { ok: false }
    }
    if (authenticate !== true) {
      return {
        ok: false,
        warning: 'Echo onboarding skipped: alexacli is not authenticated.',
      }
    }
    prompt.note(ALEXACLI_AUTH_HINTS, 'alexacli auth tips')
    const code = await runCommand(binary, ['auth'])
    if (code !== 0) {
      prompt.note(ALEXACLI_AUTH_HINTS, 'alexacli auth tips')
      return {
        ok: false,
        warning: 'alexacli auth did not complete. Echo onboarding was skipped.',
      }
    }
    const health = await provider.healthcheck()
    if (!health.ok) {
      return {
        ok: false,
        warning:
          health.detail ??
          'alexacli authentication is still not valid. Echo onboarding was skipped.',
      }
    }
    return { ok: true }
  }

  const health = await provider.healthcheck()
  if (!health.ok) {
    const auth = await authenticateAlexacli()
    if (!auth.ok) {
      return {
        configured: false,
        ...(auth.warning !== undefined ? { warning: auth.warning } : {}),
      }
    }
  }

  let devices: EchoDevice[]
  try {
    devices = await provider.listDevices()
  } catch (error) {
    if (
      error instanceof AlexacliProviderError &&
      error.code === 'ALEXACLI_AUTH_EXPIRED' &&
      !authAttempted
    ) {
      const auth = await authenticateAlexacli()
      if (!auth.ok) {
        return {
          configured: false,
          ...(auth.warning !== undefined ? { warning: auth.warning } : {}),
        }
      }
      try {
        devices = await provider.listDevices()
      } catch (retryError) {
        return {
          configured: false,
          warning: `Cannot list Echo devices: ${(retryError as Error).message}`,
        }
      }
    } else {
      return {
        configured: false,
        warning: `Cannot list Echo devices: ${(error as Error).message}`,
      }
    }
  }
  if (devices.length === 0) {
    return {
      configured: false,
      warning:
        'alexacli returned no Echo devices. Echo onboarding was skipped.',
    }
  }

  const selected = await prompt.select({
    message: 'Default Echo device',
    options: [
      ...devices.map((device) => ({
        value: `device:${device.name}`,
        label: device.name,
      })),
      { value: 'announce', label: 'Announce on all Echo devices' },
    ],
  })
  if (selected === null) {
    return { configured: false }
  }

  const enableProactive = await prompt.confirm({
    message:
      'Announce long-running task results and approval requests automatically on Echo?',
    initialValue: true,
  })
  if (enableProactive === null) {
    return { configured: false }
  }

  if (selected === 'announce') {
    setEchoConfig(options.draft, {
      mode: 'announce',
      binary,
      proactiveNotifications: enableProactive,
    })
  } else {
    const name = selected.startsWith('device:')
      ? selected.slice('device:'.length)
      : selected
    const device = devices.find((candidate) => candidate.name === name)
    if (device === undefined) {
      return {
        configured: false,
        warning: 'The selected Echo device is no longer available.',
      }
    }
    setEchoConfig(options.draft, {
      mode: 'speak',
      device: device.name,
      binary,
      proactiveNotifications: enableProactive,
    })
  }
  prompt.log.success(
    enableProactive
      ? 'Echo announcements and reverse control are enabled.'
      : 'Echo reverse control is enabled; proactive announcements are disabled.',
  )
  return { configured: true }
}

export async function maybeBindEcho(
  options: EchoBindOptions,
): Promise<EchoBindResult> {
  const outbound = record(options.draft['outbound'])
  const alexa = record(outbound['alexa'])
  if (alexa['enabled'] !== true) {
    return { bound: false }
  }

  const env = options.env ?? process.env
  const isAvailable =
    options.isAvailable ??
    ((binary, envValue) => isExecutableAvailable(binary, envValue))
  const binary =
    typeof alexa['binary'] === 'string' && alexa['binary'] !== ''
      ? alexa['binary']
      : 'alexacli'
  if (!isAvailable(binary, env)) {
    return {
      bound: false,
      warning: 'Echo binding skipped: alexacli is not available.',
    }
  }

  const provider =
    options.provider ??
    new AlexacliOutboundProvider({ binary, timeoutMs: 15000, env })
  let selected: EchoDevice | undefined
  const defaultDevice =
    typeof alexa['defaultDevice'] === 'string'
      ? alexa['defaultDevice']
      : undefined

  if (defaultDevice !== undefined) {
    const bind = await options.prompt.confirm({
      message: `Bind this Echo (${shortDeviceId(options.deviceId)}) to ${defaultDevice}?`,
      initialValue: true,
    })
    if (bind !== true) {
      return { bound: false }
    }
    selected = { name: defaultDevice }
  } else {
    try {
      const devices = await provider.listDevices()
      if (devices.length === 0) {
        return {
          bound: false,
          warning: 'Echo binding skipped: alexacli returned no Echo devices.',
        }
      }
      const choice = await options.prompt.select({
        message: `Bind this Echo (${shortDeviceId(options.deviceId)}) to which device?`,
        options: devices.map((device) => ({
          value: device.name,
          label: device.name,
        })),
      })
      if (choice === null) {
        return { bound: false }
      }
      selected = devices.find((device) => device.name === choice)
    } catch (error) {
      return {
        bound: false,
        warning: `Echo binding skipped: ${(error as Error).message}`,
      }
    }
  }

  if (selected === undefined) {
    return { bound: false }
  }

  const deviceMap = record(alexa['deviceMap'])
  deviceMap[options.deviceId] = selected.name
  alexa['deviceMap'] = deviceMap
  outbound['alexa'] = alexa
  options.draft['outbound'] = outbound
  options.prompt.log.success(
    `Bound Ask device ${shortDeviceId(options.deviceId)} to ${selected.name}.`,
  )
  return { bound: true }
}
