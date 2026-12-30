import {
  BridgeError,
  type AlexaSslCertificateType,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import type { SkillPackageSettings } from '../skill-package.js'

export type SkillPublisherErrorCode =
  | 'ASK_NOT_INSTALLED'
  | 'ASK_AUTH_REQUIRED'
  | 'AMAZON_TOS_REQUIRED'
  | 'VENDOR_AMBIGUOUS'
  | 'ENDPOINT_REQUIRED'
  | 'ENDPOINT_INVALID'
  | 'MANIFEST_UPDATE_FAILED'
  | 'MODEL_BUILD_FAILED'
  | 'MODEL_BUILD_TIMEOUT'
  | 'ENABLEMENT_FAILED'
  | 'COMMAND_FAILED'

export interface SkillPublisherErrorOptions {
  vendors?: VendorSummary[]
}

export class SkillPublisherError extends BridgeError {
  override readonly code: SkillPublisherErrorCode
  readonly vendors?: VendorSummary[]

  constructor(
    code: SkillPublisherErrorCode,
    message: string,
    options: SkillPublisherErrorOptions = {},
  ) {
    super(code, message)
    this.code = code
    if (options.vendors !== undefined) {
      this.vendors = options.vendors
    }
  }
}

export interface VendorSummary {
  id: string
  name: string
  roles: string[]
}

export type SmapiBuildState = 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN'

export interface SmapiBuildStateSnapshot {
  status: SmapiBuildState
  errors: string[]
}

export interface SkillStatusSnapshot {
  manifest: SmapiBuildStateSnapshot
  interactionModels: Record<string, SmapiBuildStateSnapshot>
}

export interface RemoteSkillManifestSummary {
  endpointUrl?: string
  sslCertificateType?: string
  locales: string[]
}

export interface RemoteSkillSummary {
  skillId: string
  nameByLocale: Record<string, string>
  stage: string
  lastUpdated?: string
  apis?: string[]
}

export interface RemoteLanguageModelSlot {
  name: string
  type: string
}

export interface RemoteLanguageModelIntent {
  name: string
  slots?: RemoteLanguageModelSlot[]
  samples?: string[]
}

export interface RemoteLanguageModelType {
  name: string
  values?: unknown[]
}

export interface RemoteLanguageModel {
  invocationName?: string
  intents: RemoteLanguageModelIntent[]
  types?: RemoteLanguageModelType[]
}

export interface AlexaSkillPublisher {
  readonly kind: string
  healthcheck(): Promise<{ ok: boolean; version?: string; detail?: string }>
  listVendors(): Promise<VendorSummary[]>
  listSkills(vendorId?: string): Promise<RemoteSkillSummary[]>
  createSkill(
    vendorId: string,
    manifestJson: string,
  ): Promise<{ skillId: string }>
  updateManifest(skillId: string, manifestJson: string): Promise<void>
  updateInteractionModel(
    skillId: string,
    locale: SupportedLocale,
    modelJson: string,
  ): Promise<void>
  getSkillStatus(skillId: string): Promise<SkillStatusSnapshot>
  enableForTesting(skillId: string): Promise<void>
  getEnablementStatus(skillId: string): Promise<boolean>
  getManifestSummary(skillId: string): Promise<RemoteSkillManifestSummary>
  getInteractionModel?(
    skillId: string,
    locale: SupportedLocale,
  ): Promise<RemoteLanguageModel | undefined>
  getInteractionModelInvocationName(
    skillId: string,
    locale: SupportedLocale,
  ): Promise<string | undefined>
}

export type DeploySkillAction = 'created' | 'updated'

export type DeploySkillStepName =
  'validate' | 'auth' | 'manifest' | 'models' | 'enablement' | 'done'

export interface DeploySkillStep {
  name: DeploySkillStepName
  message: string
}

export interface DeploySkillResult {
  action: DeploySkillAction
  skillId: string
  vendorId: string
  endpointUrl: string
  sslCertificateType: AlexaSslCertificateType
  enabledLocales: SupportedLocale[]
  enabledForTesting: true
}

export interface DeploySkillInput {
  settings: SkillPackageSettings
  vendorId?: string
  existingSkillId?: string
  buildPollIntervalMs?: number
  buildTimeoutMs?: number
  onStep?: (step: DeploySkillStep) => void
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
}

export type SkillDriftKind =
  | 'endpointUrl'
  | 'sslCertificateType'
  | 'missingLocale'
  | 'extraLocale'
  | 'interactionModel'
  | 'invocationName'
  | 'enablement'

export interface SkillDriftItem {
  kind: SkillDriftKind
  message: string
  locale?: string
  expected?: string
  actual?: string
}

export interface RemoteInteractionModelState {
  status: SmapiBuildState | 'PRESENT'
  errors: string[]
  invocationName?: string
}

export interface SkillRemoteReport {
  skillId: string
  status: SkillStatusSnapshot
  enabledForTesting: boolean
  manifest: RemoteSkillManifestSummary
  interactionModels: Record<string, RemoteInteractionModelState>
  drift: SkillDriftItem[]
  inSync: boolean
}

export interface InspectSkillInput {
  skillId: string
  settings: SkillPackageSettings
}
