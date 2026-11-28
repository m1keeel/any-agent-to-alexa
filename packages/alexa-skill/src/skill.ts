import { SkillBuilders } from "ask-sdk-core";
import type { RequestEnvelope, ResponseEnvelope } from "ask-sdk-model";
import type { BridgeGateway } from "@any-agent-alexa/core";
import { createSkillErrorHandler, createSkillHandlers } from "./handlers/index.js";

export interface CreateBridgeSkillOptions {
  defaultLocale?: string;
}

/**
 * Narrow skill surface consumed by `bridge-server`, keeping ASK model types
 * inside this package.
 */
export interface AlexaSkill {
  invoke(envelope: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function createBridgeSkill(
  gateway: BridgeGateway,
  options: CreateBridgeSkillOptions = {}
): AlexaSkill {
  const defaultLocale = options.defaultLocale ?? "es-ES";
  const skill = SkillBuilders.custom()
    .addRequestHandlers(...createSkillHandlers(gateway, defaultLocale))
    .addErrorHandlers(createSkillErrorHandler(defaultLocale))
    .create();

  return {
    async invoke(envelope: Record<string, unknown>): Promise<Record<string, unknown>> {
      const response = await skill.invoke(envelope as unknown as RequestEnvelope);
      return response as unknown as Record<string, unknown>;
    },
  };
}

export type { RequestEnvelope, ResponseEnvelope };
