import { spawn } from 'node:child_process'
import type { AlexaSslCertificateType } from '@any-agent-alexa/core'
import { isExecutableAvailable } from '@any-agent-alexa/drivers'

export interface TunnelCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface TunnelDetectionOptions {
  env?: NodeJS.ProcessEnv
  isAvailable?: (binary: string, env: NodeJS.ProcessEnv) => boolean
  run?: (
    binary: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<TunnelCommandResult>
  timeoutMs?: number
}

export interface TailscaleTunnelSuggestion {
  kind: 'tailscale'
  suggestedEndpointUrl: string
  suggestedSslCertificateType: AlexaSslCertificateType
  funnelActive: boolean
  startCommand: string
  cloudflareFallbackCommand: string
}

export interface NoTunnelSuggestion {
  kind: 'none'
  suggestedSslCertificateType: AlexaSslCertificateType
  cloudflareFallbackCommand: string
  tailscaleFallbackCommand: string
  tailscaleInstalled: boolean
  tailscaleState?: string
}

export type TunnelSuggestion = TailscaleTunnelSuggestion | NoTunnelSuggestion

export type TunnelDetector = (
  publicPort: number,
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<TunnelSuggestion>

interface TailscaleStatus {
  BackendState?: unknown
  Self?: {
    DNSName?: unknown
  }
}

const DEFAULT_TIMEOUT_MS = 3000

function cloudflareCommand(publicPort: number): string {
  return `cloudflared tunnel --url http://127.0.0.1:${String(publicPort)}`
}

function defaultRun(
  binary: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<TunnelCommandResult> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(binary, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      })
    } catch {
      resolve({ exitCode: 1, stdout: '', stderr: '' })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const finish = (exitCode: number): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', () => finish(1))
    child.on('close', (code) => {
      if (timedOut) {
        finish(1)
        return
      }
      finish(code ?? 1)
    })
  })
}

function normalizeHostname(value: string): string {
  return value.replace(/\.+$/, '')
}

/**
 * Read-only Tailscale detection. AATA never starts or modifies Tailscale or
 * Cloudflare tunnels; it only prints the exact commands the user can run.
 */
export async function detectTunnelSuggestion(
  publicPort: number,
  options: TunnelDetectionOptions = {},
): Promise<TunnelSuggestion> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const isAvailable =
    options.isAvailable ??
    ((binary, lookupEnv) => isExecutableAvailable(binary, lookupEnv))
  const run =
    options.run ??
    ((binary, args, timeout) => defaultRun(binary, args, timeout, env))
  const safeRun = async (
    binary: string,
    args: string[],
  ): Promise<TunnelCommandResult> => {
    try {
      return await run(binary, args, timeoutMs)
    } catch {
      return { exitCode: 1, stdout: '', stderr: '' }
    }
  }
  const cloudflareFallbackCommand = cloudflareCommand(publicPort)
  const tailscaleFallbackCommand = `tailscale funnel ${String(publicPort)}`
  const none = (
    tailscaleInstalled: boolean,
    tailscaleState?: string,
  ): NoTunnelSuggestion => ({
    kind: 'none',
    suggestedSslCertificateType: 'Wildcard',
    cloudflareFallbackCommand,
    tailscaleFallbackCommand,
    tailscaleInstalled,
    ...(tailscaleState !== undefined ? { tailscaleState } : {}),
  })

  if (!isAvailable('tailscale', env)) {
    return none(false)
  }

  const status = await safeRun('tailscale', ['status', '--json'])
  let parsed: TailscaleStatus | undefined
  try {
    const value = JSON.parse(status.stdout) as unknown
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as TailscaleStatus
    }
  } catch {
    parsed = undefined
  }

  const backendState =
    parsed !== undefined && typeof parsed.BackendState === 'string'
      ? parsed.BackendState.trim()
      : undefined
  const self =
    parsed?.Self !== null && typeof parsed?.Self === 'object'
      ? parsed.Self
      : undefined
  const dnsName =
    self !== undefined && typeof self.DNSName === 'string'
      ? self.DNSName.trim()
      : ''

  if (status.exitCode === 0 && backendState === 'Running' && dnsName !== '') {
    const hostname = normalizeHostname(dnsName)
    const funnel = await safeRun('tailscale', ['funnel', 'status'])
    const funnelOutput = `${funnel.stdout}\n${funnel.stderr}`
    const funnelActive =
      funnel.exitCode === 0 &&
      funnelOutput.includes(hostname) &&
      funnelOutput.includes(String(publicPort))

    return {
      kind: 'tailscale',
      suggestedEndpointUrl: `https://${hostname}/alexa`,
      suggestedSslCertificateType: 'Trusted',
      funnelActive,
      startCommand: tailscaleFallbackCommand,
      cloudflareFallbackCommand,
    }
  }

  if (backendState !== undefined && backendState !== '') {
    return none(
      true,
      backendState === 'Running' && dnsName === '' ? 'NoDnsName' : backendState,
    )
  }

  const combined = `${status.stderr}\n${status.stdout}`
  let tailscaleState = 'Unknown'
  if (/tailscale is stopped/i.test(combined)) {
    tailscaleState = 'Stopped'
  } else if (/logged out|needs ?login|not logged in/i.test(combined)) {
    tailscaleState = 'NeedsLogin'
  } else if (
    /failed to connect to local tailscaled|tailscaled.*not running/i.test(
      combined,
    )
  ) {
    tailscaleState = 'DaemonStopped'
  }
  return none(true, tailscaleState)
}
