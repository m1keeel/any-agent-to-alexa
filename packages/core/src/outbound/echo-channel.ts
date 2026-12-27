import type {
  NotificationsConfig,
  OutboundAlexaConfig,
  QuietHoursConfig,
  AlexaEchoChannelConfig,
} from '../config/index.js'
import { VoiceFormatter } from '../voice/voice-formatter.js'
import { message } from '../voice/messages.js'
import type {
  AlexaOutboundProvider,
  NotificationChannel,
  NotificationDeliveryResult,
  NotificationEvent,
  NotificationEventType,
} from './contracts.js'
import { quietHoursActive } from './quiet-hours.js'

export interface NotificationMessage {
  title: string
  spokenText: string
  truncated: boolean
}

export interface BuildNotificationMessageInput {
  event: NotificationEventType
  locale: string
  agentDisplayName: string
  resultText?: string | null
  errorMessage?: string | null
  progressSummary?: string | null
  maxSpokenChars: number
  includeResultText: boolean
}

function normalize(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function truncateToBudget(
  value: string,
  budget: number,
): { text: string; truncated: boolean } {
  const text = normalize(value)
  if (budget <= 0) {
    return { text: '', truncated: text !== '' }
  }
  if (text.length <= budget) {
    return { text, truncated: false }
  }

  const limit = Math.max(0, budget - 3)
  let cut = text.slice(0, limit)
  const lastSentence = Math.max(
    cut.lastIndexOf('. '),
    cut.lastIndexOf('! '),
    cut.lastIndexOf('? '),
  )
  if (lastSentence > limit * 0.5) {
    cut = cut.slice(0, lastSentence + 1)
  } else {
    const lastSpace = cut.lastIndexOf(' ')
    if (lastSpace > limit * 0.5) {
      cut = cut.slice(0, lastSpace)
    }
  }
  const trimmed = cut.replace(/[\s,;:.!?-]+$/u, '')
  if (trimmed === '') {
    return { text: '', truncated: true }
  }
  return { text: `${trimmed}...`, truncated: true }
}

function render(
  locale: string,
  key:
    | 'notifyJobCompleted'
    | 'notifyJobCompletedTruncated'
    | 'notifyJobCompletedDiscreet'
    | 'notifyJobFailed'
    | 'notifyJobNeedsApproval'
    | 'notifyJobProgress',
  values: Record<string, string>,
): string {
  return normalize(message(locale, key, values))
}

function completedMessage(
  input: BuildNotificationMessageInput,
): NotificationMessage {
  const title = normalize(
    message(input.locale, 'notifyTitleCompleted', {
      agent: input.agentDisplayName,
    }),
  )
  const summary = normalize(input.resultText ?? '')
  if (!input.includeResultText || summary === '') {
    return {
      title,
      spokenText: render(input.locale, 'notifyJobCompletedDiscreet', {
        agent: input.agentDisplayName,
      }),
      truncated: false,
    }
  }

  const templateBudget =
    input.maxSpokenChars -
    message(input.locale, 'notifyJobCompleted', {
      agent: input.agentDisplayName,
      summary: '',
    }).length
  const fitted = truncateToBudget(summary, templateBudget)
  if (!fitted.truncated) {
    return {
      title,
      spokenText: render(input.locale, 'notifyJobCompleted', {
        agent: input.agentDisplayName,
        summary: fitted.text,
      }),
      truncated: false,
    }
  }

  const truncatedBudget =
    input.maxSpokenChars -
    message(input.locale, 'notifyJobCompletedTruncated', {
      agent: input.agentDisplayName,
      summary: '',
    }).length
  const truncated = truncateToBudget(summary, Math.max(0, truncatedBudget))
  return {
    title,
    spokenText: render(input.locale, 'notifyJobCompletedTruncated', {
      agent: input.agentDisplayName,
      summary: truncated.text,
    }),
    truncated: true,
  }
}

function failedMessage(
  input: BuildNotificationMessageInput,
): NotificationMessage {
  const title = normalize(
    message(input.locale, 'notifyTitleFailed', {
      agent: input.agentDisplayName,
    }),
  )
  const reasonBudget =
    input.maxSpokenChars -
    message(input.locale, 'notifyJobFailed', {
      agent: input.agentDisplayName,
      reason: '',
    }).length
  const rawReason = normalize(input.errorMessage ?? '')
  const sanitized =
    rawReason === ''
      ? normalize(message(input.locale, 'failed'))
      : new VoiceFormatter({
          maxSpokenChars: Math.max(40, reasonBudget),
          maxSentences: 2,
        }).formatForSpeech(rawReason, undefined, input.locale)
  const fitted = truncateToBudget(sanitized, Math.max(0, reasonBudget))
  return {
    title,
    spokenText: render(input.locale, 'notifyJobFailed', {
      agent: input.agentDisplayName,
      reason: fitted.text,
    }),
    truncated: fitted.truncated,
  }
}

function progressMessage(
  input: BuildNotificationMessageInput,
): NotificationMessage {
  const title = normalize(
    message(input.locale, 'notifyTitleProgress', {
      agent: input.agentDisplayName,
    }),
  )
  const rawSummary = normalize(input.progressSummary ?? input.resultText ?? '')
  const summary =
    rawSummary === '' ? normalize(message(input.locale, 'working')) : rawSummary
  const templateBudget =
    input.maxSpokenChars -
    message(input.locale, 'notifyJobProgress', {
      agent: input.agentDisplayName,
      summary: '',
    }).length
  const fitted = truncateToBudget(summary, Math.max(0, templateBudget))
  return {
    title,
    spokenText: render(input.locale, 'notifyJobProgress', {
      agent: input.agentDisplayName,
      summary: fitted.text,
    }),
    truncated: fitted.truncated,
  }
}

/**
 * Builds the localized notification text shared by the Echo and webhook
 * channels. Result text arrives already sanitized by `VoiceFormatter`; the
 * failed reason is sanitized again so stack traces and paths are never spoken.
 */
export function buildNotificationMessage(
  input: BuildNotificationMessageInput,
): NotificationMessage {
  if (input.event === 'job.completed') {
    return completedMessage(input)
  }
  if (input.event === 'job.failed') {
    return failedMessage(input)
  }
  if (input.event === 'job.progress') {
    return progressMessage(input)
  }
  return {
    title: normalize(
      message(input.locale, 'notifyTitleNeedsApproval', {
        agent: input.agentDisplayName,
      }),
    ),
    spokenText: render(input.locale, 'notifyJobNeedsApproval', {
      agent: input.agentDisplayName,
    }),
    truncated: false,
  }
}

export interface EchoNotificationChannelOptions {
  provider: AlexaOutboundProvider
  outbound: OutboundAlexaConfig
  notifications: NotificationsConfig
  channel?: AlexaEchoChannelConfig
  now?: () => Date
}

export class EchoNotificationChannel implements NotificationChannel {
  readonly type = 'alexa-echo' as const
  readonly id: string
  private readonly provider: AlexaOutboundProvider
  private readonly mode: 'speak' | 'announce'
  private readonly defaultDevice: string | undefined
  private readonly outboundDefaultDevice: string | undefined
  private readonly deviceMap: Record<string, string>
  private readonly quietHours: QuietHoursConfig
  readonly events: readonly NotificationEventType[]
  private readonly includeResultText: boolean
  private readonly maxSpokenChars: number
  private readonly now: () => Date

  constructor(options: EchoNotificationChannelOptions) {
    const { outbound, notifications, channel } = options
    this.provider = options.provider
    this.id = channel?.id ?? 'alexa-echo'
    this.mode = channel?.mode ?? outbound.mode
    this.defaultDevice = channel?.defaultDevice ?? outbound.defaultDevice
    this.outboundDefaultDevice = outbound.defaultDevice
    this.deviceMap = outbound.deviceMap
    this.quietHours = channel?.quietHours ?? outbound.quietHours
    this.events = channel?.events ?? notifications.events
    this.includeResultText = notifications.includeResultText
    this.maxSpokenChars = notifications.maxSpokenChars
    this.now = options.now ?? (() => new Date())
  }

  targetsActiveVoiceDevice(deviceId: string | null): boolean {
    if (this.mode === 'announce') {
      return true
    }
    const mapped = deviceId !== null ? this.deviceMap[deviceId] : undefined
    const channelTarget = mapped ?? this.defaultDevice
    if (channelTarget === undefined || channelTarget.trim() === '') {
      return false
    }
    const sessionTarget = mapped ?? this.outboundDefaultDevice
    if (sessionTarget === undefined || sessionTarget.trim() === '') {
      return true
    }
    return (
      channelTarget.trim().toLowerCase() === sessionTarget.trim().toLowerCase()
    )
  }

  async send(event: NotificationEvent): Promise<NotificationDeliveryResult> {
    if (!this.events.includes(event.event)) {
      return this.result('skipped', 'event_not_enabled')
    }
    if (quietHoursActive(this.now(), this.quietHours)) {
      return this.result('skipped', 'quiet_hours')
    }

    const built = this.isPreRendered(event)
      ? event.message
      : buildNotificationMessage({
          event: event.event,
          locale: event.locale,
          agentDisplayName: event.job.agentDisplayName,
          resultText: event.message.spokenText,
          errorMessage: event.error?.message ?? event.message.spokenText,
          maxSpokenChars: this.maxSpokenChars,
          includeResultText: this.includeResultText,
        })

    try {
      if (this.mode === 'announce') {
        await this.provider.speak({ text: built.spokenText, announce: true })
        return this.result('sent')
      }
      const device = this.resolveTargetDevice(event.job.deviceId)
      if (device === undefined || device.trim() === '') {
        return this.result('skipped', 'no_target_device')
      }
      await this.provider.speak({ text: built.spokenText, device })
      return this.result('sent')
    } catch (error) {
      const reason = normalize((error as Error).message).slice(0, 200)
      return this.result('failed', reason)
    }
  }

  private resolveTargetDevice(deviceId: string | null): string | undefined {
    const mapped = deviceId !== null ? this.deviceMap[deviceId] : undefined
    return mapped ?? this.defaultDevice
  }

  private isPreRendered(event: NotificationEvent): boolean {
    const text = normalize(event.message.spokenText)
    const agent = event.job.agentDisplayName
    const locale = event.locale
    if (event.event === 'job.completed') {
      const discreet = normalize(
        message(locale, 'notifyJobCompletedDiscreet', { agent }),
      )
      if (text === discreet) {
        return true
      }
      if (!this.includeResultText) {
        return false
      }
      return (
        this.startsWithTemplate(text, locale, 'notifyJobCompleted', agent) ||
        this.startsWithTemplate(
          text,
          locale,
          'notifyJobCompletedTruncated',
          agent,
        )
      )
    }
    if (event.event === 'job.failed') {
      return this.startsWithTemplate(text, locale, 'notifyJobFailed', agent)
    }
    if (event.event === 'job.progress') {
      return true
    }
    return false
  }

  private startsWithTemplate(
    text: string,
    locale: string,
    key:
      'notifyJobCompleted' | 'notifyJobCompletedTruncated' | 'notifyJobFailed',
    agent: string,
  ): boolean {
    const marker = '__AATA_VALUE__'
    const rendered = message(locale, key, {
      agent,
      summary: marker,
      reason: marker,
    })
    const index = rendered.indexOf(marker)
    const prefix = index >= 0 ? rendered.slice(0, index) : rendered
    return text.startsWith(normalize(prefix))
  }

  private result(
    status: NotificationDeliveryResult['status'],
    reason?: string,
  ): NotificationDeliveryResult {
    return {
      channelId: this.id,
      channelType: this.type,
      status,
      ...(reason !== undefined ? { reason } : {}),
    }
  }
}
