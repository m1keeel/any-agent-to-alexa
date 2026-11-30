import type { ErrorHandler, HandlerInput, RequestHandler } from "ask-sdk-core";
import type { Response } from "ask-sdk-model";
import { message, type BridgeGateway } from "@any-agent-alexa/core";
import { stringsForLocale } from "../i18n.js";
import {
  HttpProgressiveResponseClient,
  type ProgressiveResponseClient,
} from "../progressive.js";

export interface SkillProgressConfig {
  enabled: boolean;
  delayMs: number;
  timeoutMs: number;
}

export interface SkillHandlerOptions {
  /** Alexa Progressive Response settings. Defaults to enabled/1200/1500. */
  progressiveResponse?: SkillProgressConfig;
  /** Injectable progressive-response client for tests and embedding. */
  progressiveClient?: ProgressiveResponseClient;
}

const DEFAULT_PROGRESS_CONFIG: SkillProgressConfig = {
  enabled: true,
  delayMs: 1200,
  timeoutMs: 1500,
};

function requestType(input: HandlerInput): string {
  return input.requestEnvelope.request.type;
}

function intentName(input: HandlerInput): string | undefined {
  const request = input.requestEnvelope.request;
  return request.type === "IntentRequest" ? request.intent.name : undefined;
}

function slotValue(input: HandlerInput, name: string): string | undefined {
  const request = input.requestEnvelope.request;
  if (request.type !== "IntentRequest") {
    return undefined;
  }
  const value = request.intent.slots?.[name]?.value?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function localeOf(input: HandlerInput, fallback: string): string {
  return input.requestEnvelope.request.locale || fallback;
}

function userIdOf(input: HandlerInput): string {
  return (
    input.requestEnvelope.context.System.user?.userId ??
    input.requestEnvelope.session?.user?.userId ??
    ""
  );
}

function respond(
  input: HandlerInput,
  speech: string,
  reprompt?: string,
  endSession = false
): Response {
  let builder = input.responseBuilder.speak(speech);
  if (reprompt !== undefined) {
    builder = builder.reprompt(reprompt);
  }
  return builder.withShouldEndSession(endSession).getResponse();
}

async function askAgent(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions
): Promise<Response> {
  const locale = localeOf(input, defaultLocale);
  const strings = stringsForLocale(locale);
  const query = slotValue(input, "query");
  if (query === undefined) {
    return respond(input, strings.askEmpty, strings.askEmptyReprompt);
  }

  // `AskAgentIntent` has a single `AMAZON.SearchQuery` slot, so the agent name
  // is whatever the user says at the start of the transcript. The gateway
  // parses it with the configured aliases and returns a clean prompt.
  const parsed = gateway.parseAgentPrompt(query);
  if (parsed.prompt.trim() === "") {
    return respond(input, strings.askEmpty, strings.askEmptyReprompt);
  }

  const progressConfig = options.progressiveResponse ?? DEFAULT_PROGRESS_CONFIG;
  const system = input.requestEnvelope.context?.System;
  const apiEndpoint = system?.apiEndpoint;
  const apiAccessToken = system?.apiAccessToken;
  const requestId = input.requestEnvelope.request?.requestId;
  const progressiveEnabled =
    progressConfig.enabled &&
    typeof apiEndpoint === "string" &&
    apiEndpoint !== "" &&
    typeof apiAccessToken === "string" &&
    apiAccessToken !== "" &&
    typeof requestId === "string" &&
    requestId !== "";

  const progressiveClient =
    options.progressiveClient ??
    new HttpProgressiveResponseClient({ timeoutMs: progressConfig.timeoutMs });
  const genericAgent = locale.toLowerCase().startsWith("es") ? "el agente" : "the agent";
  let latestProgressSpeech = message(locale, "progressiveWorking", {
    agent: genericAgent,
  });

  let settled = false;
  let progressiveTimer: ReturnType<typeof setTimeout> | undefined;

  const askInput = {
    userId: userIdOf(input),
    locale,
    query: parsed.prompt,
    ...(parsed.agentHint !== undefined ? { agentHint: parsed.agentHint } : {}),
    ...(progressiveEnabled
      ? {
          onProgress: (info: { speechText: string }): void => {
            latestProgressSpeech = info.speechText;
          },
        }
      : {}),
  };

  if (progressiveEnabled) {
    progressiveTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      void progressiveClient
        .sendSpeakDirective({
          apiEndpoint,
          apiAccessToken,
          requestId,
          speechText: latestProgressSpeech,
        })
        .catch(() => false);
    }, progressConfig.delayMs);
    progressiveTimer.unref?.();
  }

  try {
    const result = await gateway.ask(askInput);
    return respond(input, result.speechText);
  } finally {
    settled = true;
    if (progressiveTimer !== undefined) {
      clearTimeout(progressiveTimer);
    }
  }
}

async function switchContext(
  input: HandlerInput,
  gateway: BridgeGateway,
  defaultLocale: string
): Promise<Response> {
  const strings = stringsForLocale(localeOf(input, defaultLocale));
  const targetHint = slotValue(input, "target");
  const agentHint = slotValue(input, "agent");
  const workspaceHint = slotValue(input, "project");
  if (
    targetHint === undefined &&
    agentHint === undefined &&
    workspaceHint === undefined
  ) {
    return respond(input, strings.switchEmpty, strings.switchEmptyReprompt);
  }
  const result = await gateway.switchContext({
    userId: userIdOf(input),
    locale: localeOf(input, defaultLocale),
    ...(agentHint !== undefined ? { agentHint } : {}),
    ...(workspaceHint !== undefined ? { workspaceHint } : {}),
    ...(targetHint !== undefined ? { targetHint } : {}),
  });
  return respond(input, result.speechText);
}

/**
 * All custom intent handlers. Speech strings come from `i18n.ts`; business
 * decisions (agent routing, job state, policy) come exclusively from the
 * injected `BridgeGateway`.
 */
export function createSkillHandlers(
  gateway: BridgeGateway,
  defaultLocale: string,
  options: SkillHandlerOptions = {}
): RequestHandler[] {
  const launchHandler: RequestHandler = {
    canHandle(input): boolean {
      return requestType(input) === "LaunchRequest";
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale);
      const strings = stringsForLocale(locale);
      // LaunchRequest starts a new Alexa conversation. Depending on config,
      // the gateway clears stored agent sessions but keeps the last job so
      // "read me the result" still works after re-opening the skill.
      const userId = userIdOf(input);
      await gateway.startConversation(userId);
      const status = await gateway.getStatus(userId, locale);
      if (
        status.found &&
        (status.status === "queued" ||
          status.status === "running" ||
          status.status === "needs_approval")
      ) {
        // Keep the session open so the user can immediately confirm a PIN,
        // ask how it is going, or cancel the task.
        return respond(input, status.speechText, strings.welcomeReprompt);
      }
      return respond(input, strings.welcome, strings.welcomeReprompt);
    },
  };

  const askHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "AskAgentIntent";
    },
    handle(input): Promise<Response> {
      return askAgent(input, gateway, defaultLocale, options);
    },
  };

  const switchHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "SwitchContextIntent";
    },
    handle(input): Promise<Response> {
      return switchContext(input, gateway, defaultLocale);
    },
  };

  const newConversationHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "NewConversationIntent";
    },
    async handle(input): Promise<Response> {
      const strings = stringsForLocale(localeOf(input, defaultLocale));
      // Explicit reset: forget the agent session and the last-job pointer.
      await gateway.newConversation(userIdOf(input));
      return respond(input, strings.newConversation);
    },
  };

  const statusHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "StatusIntent";
    },
    async handle(input): Promise<Response> {
      const result = await gateway.getStatus(
        userIdOf(input),
        localeOf(input, defaultLocale)
      );
      return respond(input, result.speechText);
    },
  };

  const resultHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "ResultIntent";
    },
    async handle(input): Promise<Response> {
      const result = await gateway.getResult(
        userIdOf(input),
        localeOf(input, defaultLocale)
      );
      return respond(input, result.speechText);
    },
  };

  const cancelHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "CancelIntent";
    },
    async handle(input): Promise<Response> {
      const result = await gateway.cancel(
        userIdOf(input),
        localeOf(input, defaultLocale)
      );
      return respond(input, result.speechText);
    },
  };

  const confirmPinHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "ConfirmPinIntent";
    },
    async handle(input): Promise<Response> {
      const locale = localeOf(input, defaultLocale);
      const strings = stringsForLocale(locale);
      const pin = slotValue(input, "pin");
      if (pin === undefined) {
        return respond(input, strings.confirmPinEmpty, strings.confirmPinReprompt);
      }
      const result = await gateway.confirmPin({
        userId: userIdOf(input),
        locale,
        pin,
      });
      return respond(input, result.speechText);
    },
  };

  const helpHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "AMAZON.HelpIntent";
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale));
      return respond(input, strings.help, strings.helpReprompt);
    },
  };

  const stopHandler: RequestHandler = {
    canHandle(input): boolean {
      const name = intentName(input);
      return name === "AMAZON.StopIntent" || name === "AMAZON.CancelIntent";
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale));
      return respond(input, strings.goodbye, undefined, true);
    },
  };

  const fallbackHandler: RequestHandler = {
    canHandle(input): boolean {
      return intentName(input) === "AMAZON.FallbackIntent";
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale));
      return respond(input, strings.fallback, strings.fallbackReprompt);
    },
  };

  const sessionEndedHandler: RequestHandler = {
    canHandle(input): boolean {
      return requestType(input) === "SessionEndedRequest";
    },
    handle(input): Response {
      return input.responseBuilder.withShouldEndSession(true).getResponse();
    },
  };

  return [
    launchHandler,
    askHandler,
    switchHandler,
    newConversationHandler,
    statusHandler,
    resultHandler,
    cancelHandler,
    confirmPinHandler,
    helpHandler,
    stopHandler,
    fallbackHandler,
    sessionEndedHandler,
  ];
}

export function createSkillErrorHandler(defaultLocale: string): ErrorHandler {
  return {
    canHandle(): boolean {
      return true;
    },
    handle(input): Response {
      const strings = stringsForLocale(localeOf(input, defaultLocale));
      return respond(input, strings.genericError, undefined, true);
    },
  };
}
