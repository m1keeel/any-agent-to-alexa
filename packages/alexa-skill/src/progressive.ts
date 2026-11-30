export interface ProgressiveDirectiveInput {
  apiEndpoint: string;
  apiAccessToken: string;
  requestId: string;
  speechText: string;
}

export interface ProgressiveResponseClient {
  sendSpeakDirective(input: ProgressiveDirectiveInput): Promise<boolean>;
}

export interface HttpProgressiveResponseClientOptions {
  fetchImpl?: typeof fetch;
  /** Timeout (ms) for the outbound HTTPS call. Default 1500. */
  timeoutMs?: number;
}

/**
 * Best-effort Alexa Progressive Response client (`VoicePlayer.Speak`). It never
 * throws: any network error, timeout or non-2xx response returns `false`
 * because a progressive response must never break the Alexa turn.
 */
export class HttpProgressiveResponseClient implements ProgressiveResponseClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: HttpProgressiveResponseClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 1500;
  }

  async sendSpeakDirective(input: ProgressiveDirectiveInput): Promise<boolean> {
    if (
      input.apiEndpoint.trim() === "" ||
      input.apiAccessToken.trim() === "" ||
      input.requestId.trim() === ""
    ) {
      return false;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const request = this.fetchImpl(
        `${input.apiEndpoint.replace(/\/+$/, "")}/v1/directives`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${input.apiAccessToken}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
          body: JSON.stringify({
            header: { requestId: input.requestId },
            directive: {
              type: "VoicePlayer.Speak",
              speech: input.speechText,
            },
          }),
        }
      );
      request.catch(() => undefined);
      // Even an injected fetch that ignores AbortSignal must never delay the
      // Alexa turn beyond the configured timeout.
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.timeoutMs);
        timer.unref?.();
      });
      const response = await Promise.race([request, timeout]);
      if (response === null) {
        return false;
      }
      return response.ok;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
