import { z } from "zod";
import {
  DriverError,
  type AgentCapabilities,
  type AgentDriver,
  type HealthcheckResult,
  type NormalizedEvent,
  type RunHandle,
  type RunInput,
} from "@any-agent-alexa/core";

export const OpenCodeConfigSchema = z.object({
  baseUrl: z.string().url().default("http://127.0.0.1:4096"),
  directory: z.string().min(1).optional(),
  auth: z
    .object({
      username: z.string().optional(),
      password: z.string().optional(),
      bearerToken: z.string().optional(),
    })
    .optional(),
  agent: z.string().min(1).optional(),
  model: z
    .object({
      providerID: z.string().min(1),
      modelID: z.string().min(1),
    })
    .optional(),
});

export type OpenCodeConfig = z.infer<typeof OpenCodeConfigSchema>;

export interface OpenCodeDriverOptions {
  fetchImpl?: typeof fetch;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function truncate(input: string, max = 500): string {
  return input.length <= max ? input : input.slice(input.length - max);
}

const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 2 * 1024 * 1024;

/**
 * OpenCode HTTP + SSE driver. All network I/O goes through an injectable
 * `fetch`, so the full protocol is unit-testable against an ephemeral server.
 */
export class OpenCodeDriver implements AgentDriver {
  readonly kind = "opencode";
  readonly capabilities: AgentCapabilities = {
    streaming: true,
    resumeSession: true,
    cancel: true,
    readOnlyFlag: false,
    approvalGate: true,
  };

  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenCodeDriverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(config: OpenCodeConfig): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.directory !== undefined) {
      headers["x-opencode-directory"] = config.directory;
    }
    if (config.auth?.bearerToken !== undefined) {
      headers["Authorization"] = `Bearer ${config.auth.bearerToken}`;
    } else if (config.auth?.username !== undefined || config.auth?.password !== undefined) {
      const username = config.auth.username ?? "";
      const password = config.auth.password ?? "";
      headers["Authorization"] = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    }
    return headers;
  }

  async healthcheck(rawConfig: Record<string, unknown>): Promise<HealthcheckResult> {
    const parsed = OpenCodeConfigSchema.safeParse(rawConfig);
    if (!parsed.success) {
      return { ok: false, detail: parsed.error.issues.map((i) => i.message).join("; ") };
    }
    const config = parsed.data;
    const baseUrl = config.baseUrl.replace(/\/+$/, "");
    const headers = this.headers(config);
    let lastDetail = "OpenCode healthcheck failed";

    for (const path of ["/global/health", "/session"]) {
      try {
        const response = await this.fetchImpl(`${baseUrl}${path}`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(3000),
        });
        await response.text();
        if (response.ok) {
          return { ok: true, detail: `GET ${path} -> ${response.status}` };
        }
        lastDetail = `GET ${path} -> ${response.status}`;
      } catch (error) {
        lastDetail = `GET ${path} failed: ${(error as Error).message}`;
      }
    }
    return { ok: false, detail: lastDetail };
  }

  async startRun(
    input: RunInput,
    rawConfig: Record<string, unknown>,
    emit: (event: NormalizedEvent) => void
  ): Promise<RunHandle> {
    const config = OpenCodeConfigSchema.parse(rawConfig);
    const baseUrl = config.baseUrl.replace(/\/+$/, "");
    const headers = this.headers(config);

    let settled = false;
    let cancelled = false;
    let sessionId = input.externalSessionId;

    const emitOnce = (event: NormalizedEvent): void => {
      if (!settled && !cancelled) {
        emit(event);
      }
    };

    const fail = (code: string, message: string): void => {
      if (settled) {
        return;
      }
      emitOnce({ type: "error", code, message, recoverable: false });
      settled = true;
    };

    if (sessionId === undefined) {
      let response: Response;
      try {
        response = await this.fetchImpl(`${baseUrl}/session`, {
          method: "POST",
          headers,
        });
      } catch (error) {
        throw new DriverError(
          "OPENCODE_SESSION_CREATE_FAILED",
          `Cannot create OpenCode session: ${(error as Error).message}`
        );
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new DriverError(
          "OPENCODE_SESSION_CREATE_FAILED",
          `POST /session -> ${response.status} ${truncate(body)}`
        );
      }
      const payload = asRecord(await response.json().catch(() => null));
      const id = asString(payload?.["id"]) ?? asString(payload?.["sessionId"]);
      if (id === undefined) {
        throw new DriverError(
          "OPENCODE_SESSION_CREATE_FAILED",
          "OpenCode /session response did not include an id"
        );
      }
      sessionId = id;
      emitOnce({ type: "session_bound", externalSessionId: id });
    }

    const activeSessionId = sessionId;
    const sseAbort = new AbortController();
    let sseResponse: Response;
    try {
      sseResponse = await withTimeout(
        this.fetchImpl(`${baseUrl}/event`, {
          method: "GET",
          headers,
          signal: sseAbort.signal,
        }),
        5000,
        () => sseAbort.abort(),
        "OPENCODE_SSE_TIMEOUT"
      );
    } catch (error) {
      throw new DriverError(
        "OPENCODE_SSE_FAILED",
        `Cannot connect to OpenCode event stream: ${(error as Error).message}`
      );
    }

    if (!sseResponse.ok || sseResponse.body === null) {
      sseAbort.abort();
      throw new DriverError(
        "OPENCODE_SSE_FAILED",
        `GET /event -> ${sseResponse.status} (expected 200 text/event-stream)`
      );
    }

    const textByPart = new Map<string, string>();
    const roleByMessageId = new Map<string, string>();
    let textChars = 0;
    const assembledText = (): string => [...textByPart.values()].join("\n").trim();

    const storeText = (partId: string, value: string): void => {
      const previous = textByPart.get(partId) ?? "";
      const room = Math.max(0, MAX_TEXT_CHARS - (textChars - previous.length));
      const next = value.length > room ? value.slice(0, room) : value;
      textByPart.set(partId, next);
      textChars += next.length - previous.length;
    };

    const postPermission = async (permissionId: string, allow: boolean): Promise<void> => {
      try {
        await this.fetchImpl(
          `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/permissions/${encodeURIComponent(permissionId)}`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ response: allow ? "once" : "reject" }),
          }
        );
      } catch {
        // Permission responses are best-effort; fail-closed read-only still emits
        // needs_approval and the JobManager cancels the run.
      }
    };

    const handlePermission = async (properties: JsonRecord): Promise<void> => {
      const permission = asRecord(properties["permission"]);
      const permissionId =
        asString(permission?.["id"]) ??
        asString(properties["permissionId"]) ??
        asString(properties["permissionID"]) ??
        asString(properties["id"]);
      const title =
        asString(permission?.["title"]) ??
        asString(properties["title"]) ??
        "Permission requested";
      if (permissionId === undefined) {
        return;
      }
      if (input.securityMode === "auto") {
        await postPermission(permissionId, true);
        return;
      }
      await postPermission(permissionId, false);
      emitOnce({ type: "needs_approval", approvalId: permissionId, summary: title });
    };

    const handleEvent = async (payload: JsonRecord): Promise<void> => {
      const type = asString(payload["type"]);
      const properties = asRecord(payload["properties"]) ?? {};
      const part = asRecord(properties["part"]);
      const info = asRecord(properties["info"]);
      const eventSessionId =
        asString(properties["sessionID"]) ??
        asString(properties["sessionId"]) ??
        asString(part?.["sessionID"]) ??
        asString(info?.["sessionID"]);
      if (eventSessionId !== undefined && eventSessionId !== activeSessionId) {
        return;
      }

      if (type === "message.updated") {
        const messageId = asString(info?.["id"]) ?? asString(properties["messageID"]);
        const role = asString(info?.["role"]) ?? asString(properties["role"]);
        if (messageId !== undefined && role !== undefined) {
          roleByMessageId.set(messageId, role);
        }
        return;
      }

      if (type === "message.part.updated" && part !== null) {
        const partType = asString(part["type"]);
        if (partType === "text") {
          const messageId =
            asString(part["messageID"]) ?? asString(part["messageId"]);
          const role =
            asString(part["role"]) ??
            (messageId !== undefined ? roleByMessageId.get(messageId) : undefined);
          // Only assistant text is spoken. Unknown roles are skipped
          // (fail-closed) to avoid concatenating the user's prompt back into
          // the answer when OpenCode omits `role` on a part.
          if (role !== "assistant") {
            return;
          }
          const partId = asString(part["id"]) ?? messageId ?? "text";
          if (typeof part["text"] === "string") {
            storeText(partId, part["text"]);
          }
          return;
        }
        if (partType === "tool") {
          const toolName = asString(part["tool"]) ?? "tool";
          emitOnce({
            type: "progress",
            toolName,
            summary: `Tool: ${toolName}`,
          });
        }
        return;
      }

      if (type === "permission.updated" || type === "permission.asked") {
        await handlePermission(properties);
        return;
      }

      if (type === "session.idle") {
        if (settled || cancelled) {
          return;
        }
        emitOnce({ type: "completed", rawText: assembledText() });
        settled = true;
        sseAbort.abort();
        return;
      }

      if (type === "session.error") {
        const errorValue = properties["error"];
        const errorRecord = asRecord(errorValue);
        const message =
          asString(errorRecord?.["message"]) ??
          asString(errorValue) ??
          "OpenCode session error";
        fail("OPENCODE_SESSION_ERROR", message);
        sseAbort.abort();
      }
    };

    const consumeSse = async (body: ReadableStream<Uint8Array>): Promise<void> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!settled && !cancelled) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            fail("OPENCODE_STREAM_OVERFLOW", "OpenCode SSE buffer exceeded 2 MiB");
            sseAbort.abort();
            return;
          }
          buffer = buffer.replace(/\r\n/g, "\n");
          let frameEnd = buffer.indexOf("\n\n");
          while (frameEnd >= 0) {
            const frame = buffer.slice(0, frameEnd);
            buffer = buffer.slice(frameEnd + 2);
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (data !== "" && data !== "[DONE]") {
              try {
                const payload = asRecord(JSON.parse(data));
                if (payload !== null) {
                  await handleEvent(payload);
                }
              } catch {
                // Ignore malformed frames without killing the stream.
              }
            }
            if (settled || cancelled) {
              return;
            }
            frameEnd = buffer.indexOf("\n\n");
          }
        }
        if (!settled && !cancelled) {
          fail("OPENCODE_STREAM_CLOSED", "OpenCode event stream closed before session.idle");
        }
      } catch (error) {
        if (!settled && !cancelled && (error as Error).name !== "AbortError") {
          fail("OPENCODE_STREAM_ERROR", (error as Error).message);
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // Stream already closed.
        }
      }
    };

    void consumeSse(sseResponse.body);

    const promptBody: JsonRecord = {
      parts: [{ type: "text", text: input.prompt }],
    };
    if (config.model !== undefined) {
      promptBody["model"] = config.model;
    }
    if (config.agent !== undefined) {
      promptBody["agent"] = config.agent;
    }

    let promptResponse: Response;
    try {
      promptResponse = await this.fetchImpl(
        `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/prompt_async`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(promptBody),
        }
      );
    } catch (error) {
      settled = true;
      sseAbort.abort();
      throw new DriverError(
        "OPENCODE_PROMPT_FAILED",
        `Cannot dispatch prompt: ${(error as Error).message}`
      );
    }

    if (!promptResponse.ok) {
      settled = true;
      sseAbort.abort();
      const body = await promptResponse.text().catch(() => "");
      throw new DriverError(
        "OPENCODE_PROMPT_FAILED",
        `POST prompt_async -> ${promptResponse.status} ${truncate(body)}`
      );
    }
    await promptResponse.text().catch(() => undefined);

    let cancelPromise: Promise<void> | null = null;
    const handle: RunHandle = {
      cancel: async (): Promise<void> => {
        if (cancelPromise !== null) {
          return cancelPromise;
        }
        cancelled = true;
        sseAbort.abort();
        cancelPromise = (async () => {
          try {
            await this.fetchImpl(
              `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/abort`,
              {
                method: "POST",
                headers,
                signal: AbortSignal.timeout(3000),
              }
            );
          } catch {
            // The daemon may already be gone; cancellation is best-effort.
          }
          settled = true;
        })();
        return cancelPromise;
      },
    };

    return handle;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
  code: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new DriverError(code, `Timed out after ${ms} ms`));
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
