import { SkillBuilders } from 'ask-sdk-core'
import type { RequestEnvelope, ResponseEnvelope } from 'ask-sdk-model'
import type {
  BridgeGateway,
  ProgressiveResponseConfig,
} from '@any-agent-alexa/core'
import {
  createSkillErrorHandler,
  createSkillHandlers,
  type SkillHandlerOptions,
} from './handlers/index.js'
import type { ProgressiveResponseClient } from './progressive.js'

export interface CreateBridgeSkillOptions {
  defaultLocale?: string
  dialogStyle?: 'live' | 'guided'
  progressiveResponse?: Partial<ProgressiveResponseConfig>
  progressiveClient?: ProgressiveResponseClient
}

/**
 * Narrow skill surface consumed by `bridge-server`, keeping ASK model types
 * inside this package.
 */
export interface AlexaSkill {
  invoke(envelope: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function createBridgeSkill(
  gateway: BridgeGateway,
  options: CreateBridgeSkillOptions = {},
): AlexaSkill {
  const defaultLocale = options.defaultLocale ?? 'es-ES'
  const handlerOptions: SkillHandlerOptions = {
    ...(options.dialogStyle !== undefined
      ? { dialogStyle: options.dialogStyle }
      : {}),
    ...(options.progressiveResponse !== undefined
      ? {
          progressiveResponse: {
            enabled: options.progressiveResponse.enabled ?? true,
            delayMs: options.progressiveResponse.delayMs ?? 1200,
            timeoutMs: options.progressiveResponse.timeoutMs ?? 1500,
            ...(options.progressiveResponse.maxDirectives !== undefined
              ? {
                  maxDirectives: options.progressiveResponse.maxDirectives,
                }
              : {}),
            ...(options.progressiveResponse.minUpdateIntervalMs !== undefined
              ? {
                  minUpdateIntervalMs:
                    options.progressiveResponse.minUpdateIntervalMs,
                }
              : {}),
          },
        }
      : {}),
    ...(options.progressiveClient !== undefined
      ? { progressiveClient: options.progressiveClient }
      : {}),
  }
  const skill = SkillBuilders.custom()
    .addRequestHandlers(
      ...createSkillHandlers(gateway, defaultLocale, handlerOptions),
    )
    .addErrorHandlers(createSkillErrorHandler(defaultLocale))
    .create()

  return {
    async invoke(
      envelope: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const response = await skill.invoke(
        envelope as unknown as RequestEnvelope,
      )
      return response as unknown as Record<string, unknown>
    },
  }
}

export type { RequestEnvelope, ResponseEnvelope }
