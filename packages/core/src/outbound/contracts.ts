import type {
  ApprovalKind,
  HealthcheckResult,
  JobStatus,
} from '../contracts/index.js'

export interface EchoDevice {
  name: string
  serialNumber?: string
  deviceType?: string
  online?: boolean
}

export interface EchoSpeakOptions {
  text: string
  device?: string
  announce?: boolean
}

export interface EchoCommandOptions {
  text: string
  device?: string
}

export interface EchoAskResult {
  responseText: string
  raw?: unknown
}

export interface AlexaOutboundProvider {
  readonly kind: string
  healthcheck(): Promise<HealthcheckResult>
  listDevices(): Promise<EchoDevice[]>
  speak(options: EchoSpeakOptions): Promise<void>
  command(options: EchoCommandOptions): Promise<void>
  ask(options: EchoCommandOptions): Promise<EchoAskResult>
}

export type NotificationEventType =
  'job.completed' | 'job.failed' | 'job.needs_approval' | 'job.progress'

export interface NotificationEvent {
  event: NotificationEventType
  deliveryId: string
  timestamp: string
  locale: string
  job: {
    id: string
    userId: string
    deviceId: string | null
    status: JobStatus
    agentId: string
    agentDisplayName: string
    workspaceId: string | null
    workspaceDisplayName: string | null
    durationMs: number
  }
  message: {
    title: string
    spokenText: string
    truncated: boolean
    rawResult?: string
  }
  approval: {
    id: string
    kind: ApprovalKind
    summary: string
    expiresAt: string
  } | null
  error: {
    code: string
    message: string
  } | null
}

export type NotificationDeliveryStatus = 'sent' | 'skipped' | 'failed'

export interface NotificationDeliveryResult {
  channelId: string
  channelType: 'alexa-echo' | 'webhook'
  status: NotificationDeliveryStatus
  reason?: string
}

export interface NotificationChannel {
  readonly id: string
  readonly type: 'alexa-echo' | 'webhook'
  /** Effective event subscription list, when the channel has one. */
  readonly events?: readonly NotificationEventType[]
  /**
   * True when this channel would speak on the same Echo device as the active
   * voice session, so a terminal notification must wait for the session to end.
   */
  targetsActiveVoiceDevice?(deviceId: string | null): boolean
  send(event: NotificationEvent): Promise<NotificationDeliveryResult>
}
