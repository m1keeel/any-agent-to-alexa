import {
  createPairingServer,
  type PairingCandidate,
  type PairingServer,
} from '@any-agent-alexa/bridge-server'
import type {
  SignatureVerifierLike,
  TimestampVerifierLike,
} from '@any-agent-alexa/alexa-skill'
import {
  isEditableState,
  loadEditableState,
  type EditableState,
} from '../config/editable-state.js'
import {
  createCommandContext,
  emitResult,
  errorResult,
  formatAataCommand,
  type CommandOptions,
} from './common.js'

export interface SetupPairOptions extends CommandOptions {
  applicationId?: string
  port?: number
  timeout?: number
  timeoutMs?: number
  signatureVerifier?: SignatureVerifierLike
  timestampVerifier?: TimestampVerifierLike
  onListening?: () => void
}

function isAddrInUse(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false
  }
  const record = error as {
    code?: unknown
    message?: unknown
    cause?: unknown
    errors?: unknown
  }
  if (record.code === 'EADDRINUSE') {
    return true
  }
  if (
    typeof record.message === 'string' &&
    record.message.includes('EADDRINUSE')
  ) {
    return true
  }
  if (record.cause !== undefined && isAddrInUse(record.cause)) {
    return true
  }
  return (
    Array.isArray(record.errors) &&
    record.errors.some((entry) => isAddrInUse(entry))
  )
}

function editableApplicationId(state: EditableState): string | undefined {
  return state.mode === 'config'
    ? state.config.alexa.applicationId
    : state.applicationId
}

export async function runSetupPair(
  options: SetupPairOptions = {},
): Promise<number> {
  const context = createCommandContext(options)
  let editable: EditableState | null = null
  let explicitApplicationId = options.applicationId?.trim()
  if (explicitApplicationId === '') {
    explicitApplicationId = undefined
  }

  const loaded = loadEditableState(context)
  if (isEditableState(loaded)) {
    editable = loaded
  } else if (loaded.error?.code !== 'CONFIG_OR_SETUP_REQUIRED') {
    return emitResult(context.io, loaded, {
      json: context.options.json === true,
      nonInteractive: !context.interactive,
    })
  }

  const explicitFromState =
    editable !== null ? editableApplicationId(editable) : undefined
  const applicationId =
    explicitApplicationId ??
    (explicitFromState?.trim() !== '' ? explicitFromState?.trim() : undefined)
  if (applicationId === undefined || applicationId === '') {
    return emitResult(
      context.io,
      errorResult(
        context.paths,
        'PAIRING_APPLICATION_ID_REQUIRED',
        "No Alexa applicationId is configured. Pass --application-id or save one with 'aata skill configure --skill-id <id>'.",
      ),
      {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      },
    )
  }

  const host = editable?.config.server.host ?? '127.0.0.1'
  let port: number
  if (options.port !== undefined) {
    if (
      !Number.isInteger(options.port) ||
      options.port < 1 ||
      options.port > 65535
    ) {
      return emitResult(
        context.io,
        errorResult(
          context.paths,
          'PAIRING_INVALID_PORT',
          `Invalid --port ${String(options.port)}. Expected an integer between 1 and 65535.`,
        ),
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }
    port = options.port
  } else {
    port = editable?.config.server.port ?? 3456
  }

  let timeoutSeconds = 120
  if (options.timeout !== undefined) {
    if (
      !Number.isInteger(options.timeout) ||
      options.timeout < 5 ||
      options.timeout > 600
    ) {
      return emitResult(
        context.io,
        errorResult(
          context.paths,
          'PAIRING_INVALID_TIMEOUT',
          `Invalid --timeout ${String(options.timeout)}. Expected an integer between 5 and 600 seconds.`,
        ),
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
    }
    timeoutSeconds = options.timeout
  }
  const effectiveTimeoutMs = options.timeoutMs ?? timeoutSeconds * 1000
  const displayTimeoutSeconds =
    options.timeoutMs !== undefined && options.timeout === undefined
      ? Math.max(1, Math.ceil(options.timeoutMs / 1000))
      : timeoutSeconds

  let server: PairingServer | undefined
  let candidate: PairingCandidate | undefined
  let settle: (() => void) | undefined
  let timedOut = false
  let cancelled = false
  const resolveWait = (): void => {
    settle?.()
  }
  const onSignal = (): void => {
    cancelled = true
    resolveWait()
  }
  let timer: NodeJS.Timeout | undefined
  let result: number
  try {
    server = createPairingServer({
      applicationId,
      host,
      port,
      onCandidate: (received) => {
        if (candidate !== undefined) {
          return
        }
        candidate = received
        resolveWait()
      },
      onRejected: (reason) => {
        context.io.err(
          `Pairing listener ignored a POST /alexa request: ${reason}.`,
        )
      },
      ...(options.signatureVerifier !== undefined
        ? { signatureVerifier: options.signatureVerifier }
        : {}),
      ...(options.timestampVerifier !== undefined
        ? { timestampVerifier: options.timestampVerifier }
        : {}),
    })
    try {
      await server.start()
    } catch (error) {
      if (isAddrInUse(error)) {
        return emitResult(
          context.io,
          errorResult(
            context.paths,
            'PAIRING_PORT_IN_USE',
            `Cannot start the pairing listener on ${host}:${String(port)} because the port is already in use. Stop "${formatAataCommand('start', context.paths.configPath)}" or any other process using that port before pairing.`,
            {
              nextSteps: [
                `Stop the process using port ${String(port)} (for example "${formatAataCommand('start', context.paths.configPath)}"), then re-run "${formatAataCommand('setup pair', context.paths.configPath)}".`,
              ],
            },
          ),
          {
            json: context.options.json === true,
            nonInteractive: !context.interactive,
          },
        )
      }
      throw error
    }
    timer = setTimeout(() => {
      timedOut = true
      resolveWait()
    }, effectiveTimeoutMs)
    timer.unref?.()
    context.io.err(
      `Pairing listener ready on http://${host}:${String(port)}/alexa (waiting up to ${String(displayTimeoutSeconds)}s). Alexa/Echo will report an expected HTTP 403 skill error while capturing your user ID.`,
    )
    options.onListening?.()
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    if (candidate === undefined && !timedOut && !cancelled) {
      await new Promise<void>((resolve) => {
        settle = resolve
        if (candidate !== undefined || timedOut || cancelled) {
          resolve()
        }
      })
    }
    settle = undefined

    if (cancelled) {
      result = emitResult(
        context.io,
        {
          status: 'cancelled',
          actions: [],
          changed: false,
          configPath: context.paths.configPath,
        },
        {
          json: context.options.json === true,
          humanLines: ['Pairing cancelled. No changes were made.'],
        },
      )
      return result
    }
    if (timedOut || candidate === undefined) {
      result = emitResult(
        context.io,
        errorResult(
          context.paths,
          'PAIRING_TIMEOUT',
          `Timed out after ${String(displayTimeoutSeconds)}s waiting for a verified Alexa pairing request.`,
          {
            nextSteps: [
              'Verify the tunnel forwards to the bridge port and trigger the skill from an Echo or the Alexa Developer Console simulator.',
            ],
          },
        ),
        {
          json: context.options.json === true,
          nonInteractive: !context.interactive,
        },
      )
      return result
    }

    const received = candidate
    const jsonFlag = context.options.json === true ? ' --json' : ''
    const nextSteps =
      editable?.mode === 'config'
        ? [
            `Confirm with the user that Alexa user ID ${received.userId} belongs to them before allowing it.`,
            `To allow this user: ${formatAataCommand(`security users add ${received.userId} --yes`, context.paths.configPath)}`,
          ]
        : [
            `Confirm with the user that Alexa user ID ${received.userId} belongs to them before allowing it.`,
            `To finish setup: ${formatAataCommand(`setup --resume --user-id ${received.userId} --yes${jsonFlag}`, context.paths.configPath)}`,
          ]
    if (received.deviceId !== undefined) {
      nextSteps.push(
        `Optional — bind the captured Echo device: ${formatAataCommand(`echo bind --ask-device-id ${received.deviceId} --device "<name>" --yes${jsonFlag}`, context.paths.configPath)}`,
      )
    }
    result = emitResult(
      context.io,
      {
        status: 'ready',
        actions: [],
        changed: false,
        configPath: context.paths.configPath,
        data: {
          applicationId: received.applicationId,
          userId: received.userId,
          ...(received.deviceId !== undefined
            ? { deviceId: received.deviceId }
            : {}),
        },
        nextSteps,
      },
      {
        json: context.options.json === true,
        humanLines: [
          `Captured Alexa user ID: ${received.userId}`,
          ...(received.deviceId !== undefined
            ? [`Captured device ID: ${received.deviceId}`]
            : []),
        ],
        nonInteractive: !context.interactive,
      },
    )
    return result
  } catch (error) {
    return emitResult(
      context.io,
      errorResult(
        context.paths,
        error instanceof Error && 'code' in error
          ? String((error as NodeJS.ErrnoException).code)
          : 'PAIRING_FAILED',
        (error as Error).message,
      ),
      {
        json: context.options.json === true,
        nonInteractive: !context.interactive,
      },
    )
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await server?.close()
  }
}
