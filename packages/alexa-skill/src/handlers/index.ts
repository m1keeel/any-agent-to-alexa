import type { ErrorHandler, HandlerInput, RequestHandler } from 'ask-sdk-core'
import type { Response } from 'ask-sdk-model'
import {
  dialogMessage,
  message,
  type AskBridgeResult,
  type BridgeGateway,
  type JobStatusResult,
} from '@any-agent-alexa/core'
import { stringsForLocale } from '../i18n.js'
import {
  HttpProgressiveResponseClient,
  type ProgressiveResponseClient,
} from '../progressive.js'

export interface SkillProgressConfig {
  enabled: boolean
  delayMs: number
  timeoutMs: number
  maxDirectives?: number
  minUpdateIntervalMs?: number
}

export type PendingSessionAction =
  | {
      type: 'confirm_new_session'
      agentId: string
      agentDisplayName: string
      workspaceId: string | null
    }
  | {
      type: 'waiting_for_job'
      jobId: string
    }
  | {
      type: 'agent_followup'
    }

export interface SkillHandlerOptions {
  progressiveResponse?: SkillProgressConfig
  progressiveClient?: ProgressiveResponseClient
  dialogStyle?: 'live' | 'guided'
}

const DEFAULT_PROGRESS_CONFIG: SkillProgressConfig = {
  enabled: true,
  delayMs: 1200,
  timeoutMs: 1500,
  maxDirectives: 2,
  minUpdateIntervalMs: 2400,
}

function requestType(input: HandlerInput): string {
  return input.requestEnvelope.request.type
}

function intentName(input: HandlerInput): string | undefined {
  const request = input.requestEnvelope.request
  return request.type === 'IntentRequest' ? request.intent.name : undefined
}

function slotValue(input: HandlerInput, name: string): string | undefined {
  const request = input.requestEnvelope.request
  if (request.type !== 'IntentRequest') {
    return undefined
  }
  const value = request.intent.slots?.[name]?.value?.trim()
  return value === undefined || value === '' ? undefined : value
}

function localeOf(input: HandlerInput, fallback: string): string {
  return input.requestEnvelope.request.locale || fallback
}

function userIdOf(input: HandlerInput): string {
  return (
    input.requestEnvelope.context.System.user?.userId ??
    input.requestEnvelope.session?.user?.userId ??
    ''
  )
}

function deviceIdOf(input: HandlerInput): string | undefined {
  const deviceId = input.requestEnvelope.context?.System?.device?.deviceId
  return typeof deviceId === 'string' && deviceId.trim() !== ''
    ? deviceId.trim()
    : undefined
}

function sessionAttributesOf(input: HandlerInput): Record<string, unknown> {
  return input.attributesManager.getSessionAttributes() as Record<
    string,
    unknown
  >
}

function pendingActionOf(
  input: HandlerInput,
): PendingSessionAction | undefined {
  const raw = sessionAttributesOf(input)['pendingAction']
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const record = raw as Record<string, unknown>
  if (record['type'] === 'agent_followup') {
    return { type: 'agent_followup' }
  }
  if (
    record['type'] === 'waiting_for_job' &&
    typeof record['jobId'] === 'string' &&
    record['jobId'] !== ''
  ) {
    return { type: 'waiting_for_job', jobId: record['jobId'] }
  }
  if (
    record['type'] === 'confirm_new_session' &&
    typeof record['agentId'] === 'string'
  ) {
    return {
      type: 'confirm_new_session',
      agentId: record['agentId'],
      agentDisplayName:
        typeof record['agentDisplayName'] === 'string'
          ? record['agentDisplayName']
          : record['agentId'],
      workspaceId:
        typeof record['workspaceId'] === 'string'
          ? record['workspaceId']
          : null,
    }
  }
  return undefined
}

function setPendingAction(
  input: HandlerInput,
  action: PendingSessionAction | undefined,
): void {
  const attrs = sessionAttributesOf(input)
  if (action === undefined) {
    delete attrs['pendingAction']
  } else {
    attrs['pendingAction'] = action
  }
  input.attributesManager.setSessionAttributes(attrs)
}

function respond(
  input: HandlerInput,
  speech: string,
  reprompt?: string,
  endSession = false,
): Response {
  let builder = input.responseBuilder.speak(speech)
  if (!endSession) {
    builder = builder.reprompt(reprompt ?? speech)
  } else if (reprompt !== undefined) {
    builder = builder.reprompt(reprompt)
  }
  return builder.withShouldEndSession(endSession).getResponse()
}

interface ProgressiveTurn {
  update(info: { speechText: string }): void
  settle(): void
}

function createProgressiveTurn(params: {
  input: HandlerInput
  options: SkillHandlerOptions
  locale: string
  fallbackSpeech: string
}): ProgressiveTurn | undefined {
  const config: SkillProgressConfig = {
    ...DEFAULT_PROGRESS_CONFIG,
    ...(params.options.progressiveResponse ?? {}),
  }
  const system = params.input.requestEnvelope.context?.System
  const apiEndpoint = system?.apiEndpoint
  const apiAccessToken = system?.apiAccessToken
  const requestId = params.input.requestEnvelope.request?.requestId
  const enabled =
    config.enabled &&
    typeof apiEndpoint === 'string' &&
    apiEndpoint !== '' &&
    typeof apiAccessToken === 'string' &&
    apiAccessToken !== '' &&
    typeof requestId === 'string' &&
    requestId !== ''
  if (!enabled) {
    return undefined
  }
  const client =
    params.options.progressiveClient ??
    new HttpProgressiveResponseClient({ timeoutMs: config.timeoutMs })
  const maxDirectives = Math.max(1, Math.min(3, config.maxDirectives ?? 2))
  const minUpdateIntervalMs = config.minUpdateIntervalMs ?? 2400

  let settled = false
  let latestSpeech = params.fallbackSpeech
  let lastSpoken: string | null = null
  let directivesSent = 0
  let lastDirectiveAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleNextIfNeeded = (): void => {
    if (
      settled ||
      timer !== undefined ||
      directivesSent === 0 ||
      directivesSent >= maxDirectives ||
      latestSpeech === lastSpoken
    ) {
      return
    }
    const remaining = Math.max(
      0,
      minUpdateIntervalMs - (Date.now() - lastDirectiveAt),
    )
    timer = setTimeout(() => {
      timer = undefined
      void attemptDirective()
    }, remaining)
    timer.unref?.()
  }

  const attemptDirective = async (): Promise<void> => {
    if (settled || directivesSent >= maxDirectives) {
      return
    }
    const speech = latestSpeech
    if (speech.trim() === '' || speech === lastSpoken) {
      return
    }
    directivesSent += 1
    lastSpoken = speech
    lastDirectiveAt = Date.now()
    try {
      await client.sendSpeakDirective({
        apiEndpoint: apiEndpoint as string,
        apiAccessToken: apiAccessToken as string,
        requestId: requestId as string,
        speechText: speech,
      })
    } catch {
      // Progressive responses are best-effort and never break the turn.
    }
    scheduleNextIfNeeded()
  }

  const firstTimer = setTimeout(() => {
    timer = undefined
    void attemptDirective()
  }, config.delayMs)
  firstTimer.unref?.()
  timer = firstTimer

  return {
    update(info): void {
      if (info.speechText.trim() === '') {
        return
      }
      latestSpeech = info.speechText
      if (directivesSent === 0) {
        return
      }
      scheduleNextIfNeeded()
    },
    settle(): void {
      settled = true
      clearTimer()
    },
  }
}

function progressiveFallback(locale: string): string {
  return message(locale, 'progressiveWorking', {
    agent: message(locale, 'genericAgent'),
  })
}

function applyAskResultState(
  input: HandlerInput,
  locale: string,
  result: AskBridgeResult,
): string {
  const strings = stringsForLocale(locale)
  if (result.outcome === 'completed') {
    setPendingAction(input, { type: 'agent_followup' })
    return strings.liveReprompt
  }
  if (result.outcome === 'pending' || result.outcome === 'already_running') {
    if (result.jobId !== undefined) {
      setPendingAction(input, {
        type: 'waiting_for_job',
        jobId: result.jobId,
      })
      return strings.waitingReprompt
    }
    setPendingAction(input, undefined)
    return strings.liveReprompt
  }
  if (result.outcome === 'needs_approval') {
    setPendingAction(input, undefined)
    return strings.confirmPinReprompt
  }
  setPendingAction(input, undefined)
  return strings.liveReprompt
}

async function executeAsk(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions,
  query: string,
): Promise<Response> {
  const locale = localeOf(input, defaultLocale)
  const strings = stringsForLocale(locale)
  const parsed = gateway.parseAgentPrompt(query, locale)
  if (parsed.prompt.trim() === '') {
    return respond(input, strings.askEmpty, strings.askEmptyReprompt)
  }
  setPendingAction(input, undefined)

  const progress = createProgressiveTurn({
    input,
    options,
    locale,
    fallbackSpeech: progressiveFallback(locale),
  })
  const deviceId = deviceIdOf(input)
  const result = await (async (): Promise<AskBridgeResult> => {
    try {
      return await gateway.ask({
        userId: userIdOf(input),
        locale,
        query: parsed.prompt,
        ...(parsed.agentHint !== undefined
          ? { agentHint: parsed.agentHint }
          : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(progress !== undefined
          ? {
              onProgress: (info: { speechText: string }): void => {
                progress.update(info)
              },
            }
          : {}),
      })
    } finally {
      progress?.settle()
    }
  })()
  const reprompt = applyAskResultState(input, locale, result)
  return respond(input, result.speechText, reprompt)
}

function applyStatusResultState(
  input: HandlerInput,
  locale: string,
  result: JobStatusResult,
): string {
  const strings = stringsForLocale(locale)
  if (!result.found || result.status === undefined) {
    setPendingAction(input, undefined)
    return strings.liveReprompt
  }
  if (result.status === 'queued' || result.status === 'running') {
    if (result.jobId !== undefined) {
      setPendingAction(input, {
        type: 'waiting_for_job',
        jobId: result.jobId,
      })
      return strings.waitingReprompt
    }
    setPendingAction(input, undefined)
    return strings.waitingReprompt
  }
  if (result.status === 'needs_approval') {
    setPendingAction(input, undefined)
    return strings.confirmPinReprompt
  }
  setPendingAction(input, { type: 'agent_followup' })
  return strings.liveReprompt
}

async function waitOnStatus(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions,
  jobId?: string,
): Promise<Response> {
  const locale = localeOf(input, defaultLocale)
  const progress = createProgressiveTurn({
    input,
    options,
    locale,
    fallbackSpeech: progressiveFallback(locale),
  })
  let result: JobStatusResult
  try {
    if (typeof gateway.waitForStatus === 'function') {
      result = await gateway.waitForStatus({
        userId: userIdOf(input),
        locale,
        ...(jobId !== undefined ? { jobId } : {}),
        ...(progress !== undefined
          ? {
              onProgress: (info: { speechText: string }): void => {
                progress.update(info)
              },
            }
          : {}),
      })
    } else {
      result = await gateway.getStatus(userIdOf(input), locale, jobId)
    }
  } finally {
    progress?.settle()
  }
  const reprompt = applyStatusResultState(input, locale, result)
  return respond(input, result.speechText, reprompt)
}

async function handleYesNo(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions,
  yes: boolean,
): Promise<Response> {
  const locale = localeOf(input, defaultLocale)
  const strings = stringsForLocale(locale)
  const userId = userIdOf(input)
  const action = pendingActionOf(input)

  if (action?.type === 'confirm_new_session') {
    const agentName = action.agentDisplayName || action.agentId
    if (yes) {
      await gateway.clearAgentSession(
        userId,
        action.agentId,
        action.workspaceId,
      )
      setPendingAction(input, { type: 'agent_followup' })
      return respond(
        input,
        dialogMessage(locale, 'newAgentSessionStarted', { agent: agentName }),
        strings.liveReprompt,
      )
    }
    setPendingAction(input, { type: 'agent_followup' })
    return respond(
      input,
      dialogMessage(locale, 'existingAgentSessionKept', { agent: agentName }),
      strings.liveReprompt,
    )
  }

  const status = await gateway.getStatus(userId, locale)
  const activeRunning =
    status.found && (status.status === 'queued' || status.status === 'running')
  const awaitingApproval = status.found && status.status === 'needs_approval'

  if (action?.type === 'waiting_for_job' || activeRunning) {
    if (awaitingApproval) {
      setPendingAction(input, undefined)
      return respond(
        input,
        status.speechText.trim() !== ''
          ? status.speechText
          : message(locale, 'statusNeedsApproval', {
              agent: status.agentDisplayName ?? message(locale, 'genericAgent'),
            }),
        strings.confirmPinReprompt,
      )
    }
    if (yes) {
      const jobId =
        action?.type === 'waiting_for_job' ? action.jobId : status.jobId
      return await waitOnStatus(input, gateway, defaultLocale, options, jobId)
    }
    const jobId =
      action?.type === 'waiting_for_job' ? action.jobId : status.jobId
    if (action?.type === 'waiting_for_job') {
      let targetStatus: JobStatusResult | undefined =
        status.found &&
        (status.jobId === undefined || status.jobId === action.jobId)
          ? status
          : undefined
      if (targetStatus === undefined) {
        try {
          targetStatus = await gateway.getStatus(userId, locale, action.jobId)
        } catch {
          targetStatus = { found: false, speechText: '' }
        }
      }
      if (targetStatus === undefined) {
        targetStatus = { found: false, speechText: '' }
      }
      if (targetStatus.found && targetStatus.status === 'needs_approval') {
        setPendingAction(input, undefined)
        return respond(
          input,
          targetStatus.speechText.trim() !== ''
            ? targetStatus.speechText
            : message(locale, 'statusNeedsApproval', {
                agent:
                  targetStatus.agentDisplayName ??
                  message(locale, 'genericAgent'),
              }),
          strings.confirmPinReprompt,
        )
      }
      const stillRunning =
        targetStatus.found &&
        (targetStatus.status === 'queued' || targetStatus.status === 'running')
      if (!stillRunning) {
        const reprompt = applyStatusResultState(input, locale, targetStatus)
        const speech =
          targetStatus.found && targetStatus.speechText.trim() !== ''
            ? targetStatus.speechText
            : reprompt
        return respond(input, speech, reprompt)
      }
    }
    try {
      await gateway.detachFromVoice?.(userId, jobId)
    } catch {
      // Detaching is best-effort; the acknowledgement still ends the turn.
    }
    setPendingAction(input, undefined)
    return respond(input, dialogMessage(locale, 'stopWaiting'), undefined, true)
  }

  if (awaitingApproval) {
    setPendingAction(input, undefined)
    return respond(
      input,
      status.speechText.trim() !== ''
        ? status.speechText
        : message(locale, 'statusNeedsApproval', {
            agent: status.agentDisplayName ?? message(locale, 'genericAgent'),
          }),
      strings.confirmPinReprompt,
    )
  }

  if (action?.type === 'agent_followup') {
    if (!yes) {
      setPendingAction(input, undefined)
      return respond(input, strings.followupDeclined, strings.liveReprompt)
    }
    return await executeAsk(
      input,
      gateway,
      defaultLocale,
      options,
      strings.yesUtterance,
    )
  }

  return respond(input, strings.liveReprompt, strings.liveReprompt)
}

/**
 * Intent handlers only translate Alexa requests. Routing, job state and policy
 * decisions come from the injected `BridgeGateway`.
 */
export function createSkillHandlers(
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions = {},
): RequestHandler[] {
  const dialogStyle = options.dialogStyle ?? 'live'

  const launchHandler: RequestHandler = {
    canHandle(input): boolean {
      return requestType(input) === 'LaunchRequest'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const userId = userIdOf(input)
      await gateway.startConversation(userId)
      const status = await gateway.getStatus(userId, locale)
      if (
        status.found &&
        (status.status === 'queued' ||
          status.status === 'running' ||
          status.status === 'needs_approval')
      ) {
        if (status.status === 'needs_approval') {
          setPendingAction(input, undefined)
          return respond(input, status.speechText, strings.confirmPinReprompt)
        }
        if (status.jobId !== undefined) {
          setPendingAction(input, {
            type: 'waiting_for_job',
            jobId: status.jobId,
          })
        } else {
          setPendingAction(input, undefined)
        }
        return respond(input, status.speechText, strings.waitingReprompt)
      }

      setPendingAction(input, undefined)
      if (dialogStyle === 'guided') {
        return respond(input, strings.welcome, strings.welcomeReprompt)
      }
      const active = await gateway.getActiveContext(userId)
      const agentName = active.agentDisplayName ?? active.agentId
      if (agentName !== undefined && agentName.trim() !== '') {
        return respond(
          input,
          dialogMessage(locale, 'welcomeLiveAgent', { agent: agentName }),
          strings.liveReprompt,
        )
      }
      return respond(
        input,
        strings.welcomeLiveNoAgent,
        strings.welcomeLiveNoAgentReprompt,
      )
    },
  }

  const askHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'AskAgentIntent'
    },
    async handle(input): Promise<Response> {
      const query = slotValue(input, 'query')
      if (query === undefined) {
        const strings = stringsForLocale(localeOf(input, defaultLocale))
        return respond(input, strings.askEmpty, strings.askEmptyReprompt)
      }
      return await executeAsk(input, gateway, defaultLocale, options, query)
    },
  }

  const switchHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'SwitchContextIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const targetHint = slotValue(input, 'target')
      if (targetHint === undefined) {
        return respond(input, strings.switchEmpty, strings.switchEmptyReprompt)
      }
      const result = await gateway.switchContext({
        userId: userIdOf(input),
        locale,
        targetHint,
      })
      if (!result.ok) {
        setPendingAction(input, undefined)
        return respond(input, result.speechText, strings.liveReprompt)
      }
      if (result.hasExistingSession === true) {
        const agentId = result.agentId ?? ''
        const agentDisplayName = result.agentDisplayName ?? result.agentId ?? ''
        setPendingAction(input, {
          type: 'confirm_new_session',
          agentId,
          agentDisplayName,
          workspaceId: result.workspaceId ?? null,
        })
        return respond(
          input,
          result.speechText,
          strings.confirmNewSessionReprompt,
        )
      }
      setPendingAction(input, { type: 'agent_followup' })
      return respond(input, result.speechText, strings.liveReprompt)
    },
  }

  const newConversationHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'NewConversationIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      await gateway.newConversation(userIdOf(input))
      setPendingAction(input, undefined)
      return respond(input, strings.newConversation, strings.liveReprompt)
    },
  }

  const statusHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'StatusIntent'
    },
    async handle(input): Promise<Response> {
      return await waitOnStatus(input, gateway, defaultLocale, options)
    },
  }

  const resultHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'ResultIntent'
    },
    async handle(input): Promise<Response> {
      return await waitOnStatus(input, gateway, defaultLocale, options)
    },
  }

  const yesHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'AMAZON.YesIntent'
    },
    handle(input): Promise<Response> {
      return handleYesNo(input, gateway, defaultLocale, options, true)
    },
  }

  const noHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'AMAZON.NoIntent'
    },
    handle(input): Promise<Response> {
      return handleYesNo(input, gateway, defaultLocale, options, false)
    },
  }

  const cancelHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'CancelIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const result = await gateway.cancel(userIdOf(input), locale)
      if (result.cancelled) {
        setPendingAction(input, undefined)
      }
      return respond(input, result.speechText, strings.liveReprompt)
    },
  }

  const confirmPinHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'ConfirmPinIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const pin = slotValue(input, 'pin')
      if (pin === undefined) {
        return respond(
          input,
          strings.confirmPinEmpty,
          strings.confirmPinReprompt,
        )
      }
      const deviceId = deviceIdOf(input)
      const result = await gateway.confirmPin({
        userId: userIdOf(input),
        locale,
        pin,
        ...(deviceId !== undefined ? { deviceId } : {}),
      })
      let reprompt: string
      switch (result.outcome) {
        case 'completed':
          setPendingAction(input, { type: 'agent_followup' })
          reprompt = strings.liveReprompt
          break
        case 'pending':
          if (result.jobId !== undefined) {
            setPendingAction(input, {
              type: 'waiting_for_job',
              jobId: result.jobId,
            })
          } else {
            setPendingAction(input, undefined)
          }
          reprompt = strings.waitingReprompt
          break
        case 'needs_approval':
        case 'invalid_pin':
          setPendingAction(input, undefined)
          reprompt = strings.confirmPinReprompt
          break
        default:
          setPendingAction(input, undefined)
          reprompt = strings.liveReprompt
          break
      }
      return respond(input, result.speechText, reprompt)
    },
  }

  const helpHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'AMAZON.HelpIntent'
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale))
      return respond(input, strings.help, strings.helpReprompt)
    },
  }

  const stopHandler: RequestHandler = {
    canHandle(input): boolean {
      const name = intentName(input)
      return name === 'AMAZON.StopIntent' || name === 'AMAZON.CancelIntent'
    },
    async handle(input): Promise<Response> {
      const strings = stringsForLocale(localeOf(input, defaultLocale))
      try {
        await gateway.endVoiceSession?.(userIdOf(input), deviceIdOf(input))
      } catch {
        // Closing the skill must succeed even if voice-session cleanup fails.
      }
      return respond(input, strings.goodbye, undefined, true)
    },
  }

  const fallbackHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'AMAZON.FallbackIntent'
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale))
      return respond(input, strings.fallback, strings.fallbackReprompt)
    },
  }

  const sessionEndedHandler: RequestHandler = {
    canHandle(input): boolean {
      return requestType(input) === 'SessionEndedRequest'
    },
    async handle(input): Promise<Response> {
      try {
        await gateway.endVoiceSession?.(userIdOf(input), deviceIdOf(input))
      } catch {
        // The SessionEnded response must still succeed if cleanup fails.
      }
      return input.responseBuilder.withShouldEndSession(true).getResponse()
    },
  }

  return [
    launchHandler,
    askHandler,
    switchHandler,
    newConversationHandler,
    statusHandler,
    resultHandler,
    yesHandler,
    noHandler,
    cancelHandler,
    confirmPinHandler,
    helpHandler,
    stopHandler,
    fallbackHandler,
    sessionEndedHandler,
  ]
}

export function createSkillErrorHandler(defaultLocale: string): ErrorHandler {
  return {
    canHandle(): boolean {
      return true
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale))
      return respond(input, strings.genericError, undefined, true)
    },
  }
}
