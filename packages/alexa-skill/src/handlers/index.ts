import type { ErrorHandler, HandlerInput, RequestHandler } from 'ask-sdk-core'
import type { Directive, Response } from 'ask-sdk-model'
import {
  dialogMessage,
  message,
  type AskBridgeResult,
  type BridgeGateway,
  type JobStatusResult,
  type RescuedCommand,
  type SwitchContextInput,
  type SwitchContextResult,
} from '@any-agent-alexa/core'
import { buildDynamicTargetEntitiesDirective } from '../dynamic-entities.js'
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

export interface SelectableTargetOption {
  kind: 'agent' | 'workspace'
  id: string
  displayName: string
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
  | {
      type: 'select_target'
      kind: 'agent' | 'workspace' | 'any'
      options: SelectableTargetOption[]
    }
  | {
      type: 'confirm_action'
      action:
        | 'switch_agent'
        | 'switch_workspace'
        | 'switch_both'
        | 'cancel_job'
        | 'new_conversation'
      agentId?: string
      workspaceId?: string
      targetHint?: string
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

interface SlotResolution {
  id?: string
  name?: string
}

interface SlotResolutionCandidate {
  authority?: string
  id?: string
  name?: string
}

const DYNAMIC_AUTHORITY_PREFIX = 'amzn1.er-authority.echo-sdk.dynamic'

function isDynamicResolutionAuthority(authority: string | undefined): boolean {
  return (
    typeof authority === 'string' &&
    (authority === DYNAMIC_AUTHORITY_PREFIX ||
      authority.startsWith(`${DYNAMIC_AUTHORITY_PREFIX}.`))
  )
}

function slotResolutionScore(candidate: SlotResolutionCandidate): number {
  return (
    (isDynamicResolutionAuthority(candidate.authority) ? 4 : 0) +
    (candidate.id !== undefined ? 2 : 0) +
    (candidate.name !== undefined ? 1 : 0)
  )
}

function slotResolution(input: HandlerInput, name: string): SlotResolution {
  const request = input.requestEnvelope.request
  if (request.type !== 'IntentRequest') {
    return {}
  }
  const slot = request.intent.slots?.[name] as
    | {
        resolutions?: {
          resolutionsPerAuthority?: Array<{
            authority?: string
            status?: { code?: string }
            values?: Array<{
              value?: { id?: string; name?: string }
            }>
          }>
        }
      }
    | undefined
  const authorities = slot?.resolutions?.resolutionsPerAuthority ?? []
  const candidates: SlotResolutionCandidate[] = []
  for (const authority of authorities) {
    if (
      authority.status?.code !== undefined &&
      authority.status.code !== 'ER_SUCCESS_MATCH'
    ) {
      continue
    }
    for (const entry of authority.values ?? []) {
      const value = entry.value
      const id =
        typeof value?.id === 'string' && value.id.trim() !== ''
          ? value.id.trim()
          : undefined
      const resolvedName =
        typeof value?.name === 'string' && value.name.trim() !== ''
          ? value.name.trim()
          : undefined
      if (id !== undefined || resolvedName !== undefined) {
        candidates.push({
          ...(typeof authority.authority === 'string'
            ? { authority: authority.authority }
            : {}),
          ...(id !== undefined ? { id } : {}),
          ...(resolvedName !== undefined ? { name: resolvedName } : {}),
        })
      }
    }
  }
  if (candidates.length === 0) {
    return {}
  }
  let best = candidates[0]!
  let bestScore = slotResolutionScore(best)
  for (const candidate of candidates.slice(1)) {
    const score = slotResolutionScore(candidate)
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  const fallbackName = candidates.find(
    (candidate) => candidate.name !== undefined,
  )?.name
  const resolvedName = best.name ?? fallbackName
  return {
    ...(best.id !== undefined ? { id: best.id } : {}),
    ...(resolvedName !== undefined ? { name: resolvedName } : {}),
  }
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

async function activeAgentName(
  gateway: BridgeGateway,
  userId: string,
): Promise<string | undefined> {
  try {
    const active = await gateway.getActiveContext(userId)
    const name = active.agentDisplayName?.trim() || active.agentId?.trim()
    return name !== undefined && name !== '' ? name : undefined
  } catch {
    return undefined
  }
}

async function spokenAgentName(
  gateway: BridgeGateway,
  userId: string,
  locale: string,
): Promise<string> {
  return (
    (await activeAgentName(gateway, userId)) ?? message(locale, 'genericAgent')
  )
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
  if (record['type'] === 'select_target') {
    const kind =
      record['kind'] === 'agent' ||
      record['kind'] === 'workspace' ||
      record['kind'] === 'any'
        ? record['kind']
        : 'any'
    const rawOptions = record['options']
    const options: SelectableTargetOption[] = []
    if (Array.isArray(rawOptions)) {
      for (const item of rawOptions) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          continue
        }
        const option = item as Record<string, unknown>
        if (
          (option['kind'] === 'agent' || option['kind'] === 'workspace') &&
          typeof option['id'] === 'string' &&
          option['id'] !== ''
        ) {
          options.push({
            kind: option['kind'],
            id: option['id'],
            displayName:
              typeof option['displayName'] === 'string' &&
              option['displayName'] !== ''
                ? option['displayName']
                : option['id'],
          })
        }
      }
    }
    return { type: 'select_target', kind, options }
  }
  if (record['type'] === 'confirm_action') {
    const action = record['action']
    if (
      action === 'switch_agent' ||
      action === 'switch_workspace' ||
      action === 'switch_both' ||
      action === 'cancel_job' ||
      action === 'new_conversation'
    ) {
      return {
        type: 'confirm_action',
        action,
        ...(typeof record['agentId'] === 'string' && record['agentId'] !== ''
          ? { agentId: record['agentId'] }
          : {}),
        ...(typeof record['workspaceId'] === 'string' &&
        record['workspaceId'] !== ''
          ? { workspaceId: record['workspaceId'] }
          : {}),
        ...(typeof record['targetHint'] === 'string' &&
        record['targetHint'] !== ''
          ? { targetHint: record['targetHint'] }
          : {}),
      }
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
  directives?: Directive[],
): Response {
  let builder = input.responseBuilder.speak(speech)
  if (!endSession) {
    builder = builder.reprompt(reprompt ?? speech)
  } else if (reprompt !== undefined) {
    builder = builder.reprompt(reprompt)
  }
  const response = builder.withShouldEndSession(endSession).getResponse()
  if (
    response.shouldEndSession === false &&
    directives !== undefined &&
    directives.length > 0
  ) {
    response.directives = [...(response.directives ?? []), ...directives]
  }
  return response
}

function formatOptionList(options: readonly SelectableTargetOption[]): string {
  return options
    .map((option, index) => `${String(index + 1)}, ${option.displayName}`)
    .join('; ')
}

async function switchOptionsDirectives(
  gateway: BridgeGateway,
  userId: string,
): Promise<Directive[] | undefined> {
  if (typeof gateway.listSwitchOptions !== 'function') {
    return undefined
  }
  try {
    const snapshot = await gateway.listSwitchOptions(userId)
    const directive = buildDynamicTargetEntitiesDirective(snapshot)
    return directive === undefined ? undefined : [directive]
  } catch {
    return undefined
  }
}

function normalizeOptionText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseDynamicTargetId(
  id: string | undefined,
): { kind: 'agent' | 'workspace'; id: string } | undefined {
  if (id === undefined) {
    return undefined
  }
  if (id.startsWith('agent:')) {
    const value = id.slice('agent:'.length).trim()
    return value === '' ? undefined : { kind: 'agent', id: value }
  }
  if (id.startsWith('workspace:')) {
    const value = id.slice('workspace:'.length).trim()
    return value === '' ? undefined : { kind: 'workspace', id: value }
  }
  return undefined
}

function applySwitchContextResult(
  input: HandlerInput,
  strings: ReturnType<typeof stringsForLocale>,
  result: SwitchContextResult,
): Response {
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
    return respond(input, result.speechText, strings.confirmNewSessionReprompt)
  }
  setPendingAction(input, { type: 'agent_followup' })
  return respond(input, result.speechText, strings.liveReprompt)
}

async function presentSwitchSelector(
  input: HandlerInput,
  gateway: BridgeGateway,
  locale: string,
  kind: 'agent' | 'workspace' | 'any',
  notFound: boolean,
): Promise<Response> {
  const strings = stringsForLocale(locale)
  if (typeof gateway.listSwitchOptions !== 'function') {
    setPendingAction(input, undefined)
    const agent = await spokenAgentName(gateway, userIdOf(input), locale)
    return respond(
      input,
      strings.switchEmpty,
      dialogMessage(locale, 'switchEmptyReprompt', { agent }),
    )
  }
  let snapshot
  try {
    snapshot = await gateway.listSwitchOptions(userIdOf(input))
  } catch {
    setPendingAction(input, undefined)
    const agent = await spokenAgentName(gateway, userIdOf(input), locale)
    return respond(
      input,
      strings.switchEmpty,
      dialogMessage(locale, 'switchEmptyReprompt', { agent }),
    )
  }

  let resolvedKind: 'agent' | 'workspace'
  if (kind === 'any') {
    if (snapshot.agents.length > 1 || snapshot.workspaces.length > 0) {
      setPendingAction(input, undefined)
      return respond(
        input,
        dialogMessage(locale, 'chooseContextKindPrompt'),
        strings.liveReprompt,
      )
    }
    if (snapshot.agents.length === 0) {
      setPendingAction(input, undefined)
      return respond(
        input,
        dialogMessage(locale, 'chooseNoAgents'),
        strings.liveReprompt,
      )
    }
    resolvedKind = 'agent'
  } else {
    resolvedKind = kind
  }

  const items: SelectableTargetOption[] =
    resolvedKind === 'agent'
      ? snapshot.agents.map((agent) => ({
          kind: 'agent' as const,
          id: agent.id,
          displayName: agent.displayName,
        }))
      : snapshot.workspaces.map((workspace) => ({
          kind: 'workspace' as const,
          id: workspace.id,
          displayName: workspace.displayName,
        }))
  const activeId =
    resolvedKind === 'agent'
      ? snapshot.activeAgentId
      : (snapshot.activeWorkspaceId ?? undefined)

  if (items.length === 0) {
    setPendingAction(input, undefined)
    return respond(
      input,
      dialogMessage(
        locale,
        resolvedKind === 'agent' ? 'chooseNoAgents' : 'chooseNoWorkspaces',
      ),
      strings.liveReprompt,
    )
  }
  if (items.length === 1 && items[0]!.id === activeId) {
    setPendingAction(input, undefined)
    return respond(
      input,
      dialogMessage(
        locale,
        resolvedKind === 'agent'
          ? 'chooseAlreadyOnlyAgent'
          : 'chooseAlreadyOnlyWorkspace',
        { target: items[0]!.displayName },
      ),
      strings.liveReprompt,
    )
  }

  const alternatives = items.filter((item) => item.id !== activeId)
  if (!notFound && alternatives.length === 1) {
    const option = alternatives[0]!
    setPendingAction(input, {
      type: 'confirm_action',
      action: resolvedKind === 'agent' ? 'switch_agent' : 'switch_workspace',
      ...(resolvedKind === 'agent'
        ? { agentId: option.id }
        : { workspaceId: option.id }),
    })
    return respond(
      input,
      dialogMessage(
        locale,
        resolvedKind === 'agent'
          ? 'chooseSingleAgentConfirm'
          : 'chooseSingleWorkspaceConfirm',
        { target: option.displayName },
      ),
      dialogMessage(locale, 'confirmActionReprompt'),
    )
  }

  const ordered =
    items.length > 5
      ? [
          ...items.filter((item) => item.id !== activeId),
          ...items.filter((item) => item.id === activeId),
        ]
      : items
  const options = ordered.slice(0, 5)
  const optionList = formatOptionList(options)
  setPendingAction(input, {
    type: 'select_target',
    kind: resolvedKind,
    options,
  })
  const speechKey = notFound
    ? resolvedKind === 'agent'
      ? 'chooseAgentNotFoundPrompt'
      : 'chooseWorkspaceNotFoundPrompt'
    : resolvedKind === 'agent'
      ? 'chooseAgentPrompt'
      : 'chooseWorkspacePrompt'
  const directive = buildDynamicTargetEntitiesDirective(snapshot)
  return respond(
    input,
    dialogMessage(locale, speechKey, { options: optionList }),
    dialogMessage(locale, 'chooseReprompt', { options: optionList }),
    false,
    directive !== undefined ? [directive] : undefined,
  )
}

function selectTargetOption(
  action: Extract<PendingSessionAction, { type: 'select_target' }>,
  optionNumber: string | undefined,
  targetEntity: string | undefined,
  resolutionId: string | undefined,
): SelectableTargetOption | undefined {
  if (optionNumber !== undefined) {
    const match = /^(\d+)$/.exec(optionNumber)
    if (match !== null) {
      const index = Number.parseInt(match[1]!, 10)
      if (index >= 1 && index <= action.options.length) {
        return action.options[index - 1]
      }
    }
  }
  if (targetEntity !== undefined) {
    const parsed = parseDynamicTargetId(resolutionId)
    if (parsed !== undefined) {
      const option = action.options.find(
        (candidate) =>
          candidate.kind === parsed.kind && candidate.id === parsed.id,
      )
      if (option !== undefined) {
        return option
      }
      if (action.kind === 'any' || action.kind === parsed.kind) {
        return {
          kind: parsed.kind,
          id: parsed.id,
          displayName: targetEntity ?? parsed.id,
        }
      }
    }
    const normalized = normalizeOptionText(targetEntity)
    if (normalized !== '') {
      const matches = action.options.filter(
        (candidate) =>
          normalizeOptionText(candidate.id) === normalized ||
          normalizeOptionText(candidate.displayName) === normalized,
      )
      if (matches.length === 1) {
        return matches[0]
      }
    }
  }
  return undefined
}

function switchContextInputForAction(
  action: Extract<PendingSessionAction, { type: 'confirm_action' }>,
  userId: string,
  locale: string,
): SwitchContextInput {
  return {
    userId,
    locale,
    ...(action.agentId !== undefined ? { agentHint: action.agentId } : {}),
    ...(action.workspaceId !== undefined
      ? { workspaceHint: action.workspaceId }
      : {}),
    ...(action.targetHint !== undefined
      ? { targetHint: action.targetHint }
      : {}),
  }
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
    const agent = await spokenAgentName(gateway, userIdOf(input), locale)
    return respond(
      input,
      strings.askEmpty,
      dialogMessage(locale, 'askEmptyReprompt', { agent }),
    )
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
  const status = await gateway.getStatus(userId, locale)
  const activeRunning =
    status.found && (status.status === 'queued' || status.status === 'running')
  const awaitingApproval = status.found && status.status === 'needs_approval'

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

  if (action?.type === 'confirm_action') {
    if (!yes) {
      setPendingAction(input, undefined)
      return respond(
        input,
        dialogMessage(locale, 'confirmActionDeclined'),
        strings.liveReprompt,
      )
    }
    switch (action.action) {
      case 'cancel_job': {
        const result = await gateway.cancel(userId, locale)
        setPendingAction(input, undefined)
        return respond(input, result.speechText, strings.liveReprompt)
      }
      case 'new_conversation': {
        await gateway.newConversation(userId)
        setPendingAction(input, undefined)
        return respond(input, strings.newConversation, strings.liveReprompt)
      }
      case 'switch_agent':
      case 'switch_workspace':
      case 'switch_both': {
        const result = await gateway.switchContext(
          switchContextInputForAction(action, userId, locale),
        )
        return applySwitchContextResult(input, strings, result)
      }
    }
  }

  if (action?.type === 'select_target') {
    if (!yes) {
      setPendingAction(input, undefined)
      return respond(
        input,
        dialogMessage(locale, 'confirmActionDeclined'),
        strings.liveReprompt,
      )
    }
    const reprompt = dialogMessage(locale, 'chooseReprompt', {
      options: formatOptionList(action.options),
    })
    setPendingAction(input, action)
    return respond(input, reprompt, reprompt)
  }

  if (action?.type === 'waiting_for_job' || activeRunning) {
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

async function handleRescuedCommand(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions,
  rescued: RescuedCommand,
): Promise<Response> {
  const locale = localeOf(input, defaultLocale)
  const reprompt = dialogMessage(locale, 'confirmActionReprompt')
  switch (rescued.kind) {
    case 'status':
    case 'result':
      return await waitOnStatus(input, gateway, defaultLocale, options)
    case 'cancel_job':
      setPendingAction(input, {
        type: 'confirm_action',
        action: 'cancel_job',
      })
      return respond(
        input,
        dialogMessage(locale, 'confirmActionCancelJob'),
        reprompt,
      )
    case 'new_conversation':
      setPendingAction(input, {
        type: 'confirm_action',
        action: 'new_conversation',
      })
      return respond(
        input,
        dialogMessage(locale, 'confirmActionNewConversation'),
        reprompt,
      )
    case 'start_switch':
      return await presentSwitchSelector(
        input,
        gateway,
        locale,
        rescued.targetKind,
        false,
      )
    case 'switch_target': {
      const resolved = rescued.resolved
      if (resolved !== undefined) {
        const hasAgent = resolved.agentId !== undefined
        const hasWorkspace = resolved.workspaceId !== undefined
        if (hasAgent && hasWorkspace) {
          setPendingAction(input, {
            type: 'confirm_action',
            action: 'switch_both',
            agentId: resolved.agentId!,
            workspaceId: resolved.workspaceId!,
          })
          return respond(
            input,
            dialogMessage(locale, 'confirmActionSwitchBoth', {
              agent: resolved.agentDisplayName ?? resolved.agentId ?? '',
              workspace:
                resolved.workspaceDisplayName ?? resolved.workspaceId ?? '',
            }),
            reprompt,
          )
        }
        if (hasAgent) {
          setPendingAction(input, {
            type: 'confirm_action',
            action: 'switch_agent',
            agentId: resolved.agentId!,
          })
          return respond(
            input,
            dialogMessage(locale, 'confirmActionSwitchAgent', {
              target: resolved.agentDisplayName ?? resolved.agentId ?? '',
            }),
            reprompt,
          )
        }
        if (hasWorkspace) {
          setPendingAction(input, {
            type: 'confirm_action',
            action: 'switch_workspace',
            workspaceId: resolved.workspaceId!,
          })
          return respond(
            input,
            dialogMessage(locale, 'confirmActionSwitchWorkspace', {
              target:
                resolved.workspaceDisplayName ?? resolved.workspaceId ?? '',
            }),
            reprompt,
          )
        }
      }
      return await presentSwitchSelector(
        input,
        gateway,
        locale,
        rescued.targetKind,
        true,
      )
    }
  }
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
      const directive = await switchOptionsDirectives(gateway, userId)
      const deviceId = deviceIdOf(input)
      await gateway.startConversation(userId, deviceId)
      const status = await gateway.getStatus(userId, locale)
      if (
        status.found &&
        (status.status === 'queued' ||
          status.status === 'running' ||
          status.status === 'needs_approval')
      ) {
        if (status.status === 'needs_approval') {
          setPendingAction(input, undefined)
          return respond(
            input,
            status.speechText,
            strings.confirmPinReprompt,
            false,
            directive,
          )
        }
        if (status.jobId !== undefined) {
          setPendingAction(input, {
            type: 'waiting_for_job',
            jobId: status.jobId,
          })
        } else {
          setPendingAction(input, undefined)
        }
        return respond(
          input,
          status.speechText,
          strings.waitingReprompt,
          false,
          directive,
        )
      }

      setPendingAction(input, undefined)
      if (dialogStyle === 'guided') {
        const agent = await spokenAgentName(gateway, userId, locale)
        return respond(
          input,
          dialogMessage(locale, 'welcome', { agent }),
          dialogMessage(locale, 'welcomeReprompt', { agent }),
          false,
          directive,
        )
      }
      const agentName = await activeAgentName(gateway, userId)
      if (agentName !== undefined) {
        return respond(
          input,
          dialogMessage(locale, 'welcomeLiveAgent', { agent: agentName }),
          strings.liveReprompt,
          false,
          directive,
        )
      }
      return respond(
        input,
        strings.welcomeLiveNoAgent,
        strings.welcomeLiveNoAgentReprompt,
        false,
        directive,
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
        const locale = localeOf(input, defaultLocale)
        const strings = stringsForLocale(locale)
        const agent = await spokenAgentName(gateway, userIdOf(input), locale)
        return respond(
          input,
          strings.askEmpty,
          dialogMessage(locale, 'askEmptyReprompt', { agent }),
        )
      }
      if (typeof gateway.classifyAskCommand === 'function') {
        const locale = localeOf(input, defaultLocale)
        const rescued = await gateway.classifyAskCommand({
          userId: userIdOf(input),
          locale,
          query,
        })
        if (rescued !== null) {
          return await handleRescuedCommand(
            input,
            gateway,
            defaultLocale,
            options,
            rescued,
          )
        }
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
        const agent = await spokenAgentName(gateway, userIdOf(input), locale)
        return respond(
          input,
          strings.switchEmpty,
          dialogMessage(locale, 'switchEmptyReprompt', { agent }),
        )
      }
      const result = await gateway.switchContext({
        userId: userIdOf(input),
        locale,
        targetHint,
      })
      if (!result.ok) {
        if (
          typeof gateway.listSwitchOptions === 'function' &&
          (result.errorCode === 'AGENT_NOT_FOUND' ||
            result.errorCode === 'WORKSPACE_NOT_FOUND' ||
            result.errorCode === 'AMBIGUOUS_MATCH')
        ) {
          const derivedKind =
            result.hintKind ??
            (result.errorCode === 'AGENT_NOT_FOUND'
              ? 'agent'
              : result.errorCode === 'WORKSPACE_NOT_FOUND'
                ? 'workspace'
                : 'any')
          return await presentSwitchSelector(
            input,
            gateway,
            locale,
            derivedKind,
            true,
          )
        }
        setPendingAction(input, undefined)
        return respond(input, result.speechText, strings.liveReprompt)
      }
      return applySwitchContextResult(input, strings, result)
    },
  }

  const startSwitchHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'StartSwitchIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const userId = userIdOf(input)
      const status = await gateway.getStatus(userId, locale)
      if (status.found && status.status === 'needs_approval') {
        setPendingAction(input, undefined)
        return respond(
          input,
          message(locale, 'statusNeedsApproval', {
            agent: status.agentDisplayName ?? message(locale, 'genericAgent'),
          }),
          strings.confirmPinReprompt,
        )
      }
      const resolution = slotResolution(input, 'contextKind')
      const kind =
        resolution.id === 'agent' || resolution.id === 'workspace'
          ? resolution.id
          : undefined
      if (kind === undefined) {
        setPendingAction(input, undefined)
        return respond(
          input,
          dialogMessage(locale, 'chooseContextKindPrompt'),
          strings.liveReprompt,
        )
      }
      return await presentSwitchSelector(input, gateway, locale, kind, false)
    },
  }

  const selectOptionHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === 'SelectOptionIntent'
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const userId = userIdOf(input)
      const status = await gateway.getStatus(userId, locale)
      if (status.found && status.status === 'needs_approval') {
        setPendingAction(input, undefined)
        return respond(
          input,
          message(locale, 'statusNeedsApproval', {
            agent: status.agentDisplayName ?? message(locale, 'genericAgent'),
          }),
          strings.confirmPinReprompt,
        )
      }
      const action = pendingActionOf(input)
      const optionNumber = slotValue(input, 'optionNumber')
      const targetEntity = slotValue(input, 'targetEntity')
      const resolution = slotResolution(input, 'targetEntity')

      if (action?.type === 'select_target') {
        const selected = selectTargetOption(
          action,
          optionNumber,
          targetEntity,
          resolution.id,
        )
        if (selected !== undefined) {
          const result = await gateway.switchContext({
            userId,
            locale,
            ...(selected.kind === 'agent'
              ? { agentHint: selected.id }
              : { workspaceHint: selected.id }),
          })
          return applySwitchContextResult(input, strings, result)
        }
        const optionList = formatOptionList(action.options)
        setPendingAction(input, action)
        return respond(
          input,
          dialogMessage(locale, 'chooseInvalidOption', {
            options: optionList,
          }),
          dialogMessage(locale, 'chooseReprompt', { options: optionList }),
        )
      }

      if (targetEntity !== undefined) {
        const parsed = parseDynamicTargetId(resolution.id)
        if (parsed !== undefined) {
          const targetName = resolution.name ?? targetEntity
          if (parsed.kind === 'agent') {
            setPendingAction(input, {
              type: 'confirm_action',
              action: 'switch_agent',
              agentId: parsed.id,
            })
            return respond(
              input,
              dialogMessage(locale, 'confirmActionSwitchAgent', {
                target: targetName,
              }),
              dialogMessage(locale, 'confirmActionReprompt'),
            )
          }
          setPendingAction(input, {
            type: 'confirm_action',
            action: 'switch_workspace',
            workspaceId: parsed.id,
          })
          return respond(
            input,
            dialogMessage(locale, 'confirmActionSwitchWorkspace', {
              target: targetName,
            }),
            dialogMessage(locale, 'confirmActionReprompt'),
          )
        }
      }
      if (action !== undefined) {
        setPendingAction(input, action)
      }
      const agent = await spokenAgentName(gateway, userId, locale)
      return respond(
        input,
        dialogMessage(locale, 'fallbackContextHint'),
        dialogMessage(locale, 'fallbackReprompt', { agent }),
      )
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
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const agent = await spokenAgentName(gateway, userIdOf(input), locale)
      return respond(
        input,
        dialogMessage(locale, 'help', { agent }),
        dialogMessage(locale, 'helpReprompt', { agent }),
      )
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
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale)
      const strings = stringsForLocale(locale)
      const userId = userIdOf(input)
      const action = pendingActionOf(input)
      const status = await gateway.getStatus(userId, locale)
      if (status.found && status.status === 'needs_approval') {
        if (action !== undefined) {
          setPendingAction(input, action)
        }
        return respond(
          input,
          message(locale, 'statusNeedsApproval', {
            agent: status.agentDisplayName ?? message(locale, 'genericAgent'),
          }),
          strings.confirmPinReprompt,
        )
      }
      if (action?.type === 'select_target') {
        const options = formatOptionList(action.options)
        const speech = dialogMessage(locale, 'chooseReprompt', { options })
        const directive = await switchOptionsDirectives(gateway, userId)
        setPendingAction(input, action)
        return respond(input, speech, speech, false, directive)
      }
      if (
        action?.type === 'confirm_action' ||
        action?.type === 'confirm_new_session'
      ) {
        const speech = dialogMessage(locale, 'confirmActionReprompt')
        setPendingAction(input, action)
        return respond(input, speech, speech)
      }
      if (
        status.found &&
        (status.status === 'queued' || status.status === 'running')
      ) {
        return respond(
          input,
          dialogMessage(locale, 'fallbackWaitingHint'),
          strings.waitingReprompt,
        )
      }
      const agent = await spokenAgentName(gateway, userId, locale)
      return respond(
        input,
        dialogMessage(locale, 'fallbackContextHint'),
        dialogMessage(locale, 'fallbackReprompt', { agent }),
      )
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
    startSwitchHandler,
    selectOptionHandler,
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
