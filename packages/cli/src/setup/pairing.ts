import {
  createPairingServer,
  type PairingCandidate,
  type PairingServer,
} from '@any-agent-alexa/bridge-server'
import type {
  SignatureVerifierLike,
  TimestampVerifierLike,
} from '@any-agent-alexa/alexa-skill'
import type { PromptAdapter } from '../ui/clack.js'

export interface PairingFlowOptions {
  applicationId: string
  host: string
  port: number
  prompt: PromptAdapter
  timeoutMs?: number
  signatureVerifier?: SignatureVerifierLike
  timestampVerifier?: TimestampVerifierLike
  onListening?: () => void
}

export type PairingFlowResult =
  | { status: 'confirmed'; candidate: PairingCandidate }
  | { status: 'cancelled' }
  | { status: 'timed_out' }
  | { status: 'failed'; error: Error }

interface PendingCandidate {
  resolve(candidate: PairingCandidate | undefined): void
}

/**
 * Starts the pairing-only listener and waits for one locally confirmed
 * candidate. The listener is always closed before this function returns.
 */
export async function runPairingFlow(
  options: PairingFlowOptions,
): Promise<PairingFlowResult> {
  let server: PairingServer | undefined
  let pending: PendingCandidate | undefined
  let candidate: PairingCandidate | undefined
  let cancelled = false
  let timedOut = false

  const onSignal = (): void => {
    cancelled = true
    pending?.resolve(undefined)
  }
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000
  const timer = setTimeout(() => {
    timedOut = true
    pending?.resolve(undefined)
  }, timeoutMs)
  timer.unref?.()

  try {
    server = createPairingServer({
      applicationId: options.applicationId,
      host: options.host,
      port: options.port,
      onCandidate: (received) => {
        if (candidate !== undefined) {
          return
        }
        candidate = received
        pending?.resolve(received)
      },
      onRejected: (reason) => {
        options.prompt.log.warn(
          `Ignored an incoming POST /alexa request: ${reason}.`,
        )
      },
      ...(options.signatureVerifier !== undefined
        ? { signatureVerifier: options.signatureVerifier }
        : {}),
      ...(options.timestampVerifier !== undefined
        ? { timestampVerifier: options.timestampVerifier }
        : {}),
    })
    await server.start()
    options.onListening?.()
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    options.prompt.log.info(
      `Pairing listener is running on http://${options.host}:${String(options.port)}/alexa`,
    )
    options.prompt.log.info(
      'Make a request from the Alexa simulator or an Echo, then confirm the captured user locally.',
    )
    options.prompt.log.info(
      'Note: Alexa/Echo will report a skill error during pairing. This is expected because the temporary listener intentionally responds with HTTP 403 until you confirm your user locally.',
    )

    for (;;) {
      if (cancelled || timedOut) {
        break
      }
      if (candidate === undefined) {
        const received = await new Promise<PairingCandidate | undefined>(
          (resolve) => {
            pending = { resolve }
            if (candidate !== undefined) {
              resolve(candidate)
            }
          },
        )
        pending = undefined
        if (received === undefined) {
          break
        }
      }
      const current = candidate
      candidate = undefined
      if (current === undefined) {
        break
      }

      options.prompt.log.message(
        `A verified Alexa request was received for Skill ID ${current.applicationId}.`,
      )
      options.prompt.log.message(`Alexa user ID: ${current.userId}`)
      const allow = await options.prompt.confirm({
        message: 'Allow this user in config.json?',
        initialValue: false,
      })
      if (allow === null) {
        return { status: 'cancelled' }
      }
      if (allow) {
        return { status: 'confirmed', candidate: current }
      }
      options.prompt.log.warn(
        'User not added. Waiting for another verified request. Press Ctrl-C to cancel.',
      )
    }

    if (timedOut) {
      options.prompt.log.warn('Pairing timed out. Setup state was preserved.')
      return { status: 'timed_out' }
    }
    options.prompt.log.warn('Pairing cancelled. Setup state was preserved.')
    return { status: 'cancelled' }
  } catch (error) {
    return { status: 'failed', error: error as Error }
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await server?.close()
  }
}
