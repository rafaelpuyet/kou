import type { LanguageModel } from "ai";
import { currentRunScope } from "../tools/run-scope.js";
import { SAME_ANSWER } from "./native/model.js";
import { appendUsage, localDay, type UsageOrigin, type UsageOutcome } from "../usage/ledger.js";

interface CapturedTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface UsageContext {
  dataDir: string;
  provider: string;
  modelId: string;
}

function token(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function readUsage(raw: unknown): CapturedTokens {
  if (typeof raw !== "object" || raw === null) {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  }
  const usage = raw as Record<string, unknown>;
  const input = usage["inputTokens"];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  if (typeof input === "number") {
    inputTokens = token(input);
    cacheReadTokens = token(usage["cachedInputTokens"]);
  } else if (typeof input === "object" && input !== null) {
    const nested = input as Record<string, unknown>;
    const noCache = token(nested["noCache"]);
    cacheReadTokens = token(nested["cacheRead"]);
    cacheWriteTokens = token(nested["cacheWrite"]);
    inputTokens =
      typeof nested["total"] === "number"
        ? token(nested["total"])
        : noCache + cacheReadTokens + cacheWriteTokens;
  }
  if (cacheReadTokens === 0) cacheReadTokens = token(usage["cachedInputTokens"]);
  const output = usage["outputTokens"];
  const outputTokens =
    typeof output === "number"
      ? token(output)
      : typeof output === "object" && output !== null
        ? token((output as Record<string, unknown>)["total"])
        : 0;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function finishFailed(reason: unknown): boolean {
  if (typeof reason === "string") return reason === "error";
  if (typeof reason === "object" && reason !== null) {
    return (reason as { unified?: unknown }).unified === "error";
  }
  return false;
}

function classifyError(error: unknown): string {
  let name = "";
  let message = "";
  let status = 0;
  let code = "";
  if (error instanceof Error) {
    name = error.name.toLowerCase();
    message = error.message.toLowerCase();
  } else if (typeof error === "string") {
    message = error.toLowerCase();
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as Record<string, unknown>;
    if (name === "" && typeof rec["name"] === "string") name = rec["name"].toLowerCase();
    if (message === "" && typeof rec["message"] === "string") message = rec["message"].toLowerCase();
    code = typeof rec["code"] === "string" ? rec["code"].toLowerCase() : "";
    const rawStatus = rec["statusCode"] ?? rec["status"];
    if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) status = rawStatus;
  }
  if (
    status === 401 ||
    status === 403 ||
    /unauthor|forbidden|authenticat|api key|invalid key|invalid api/.test(message)
  ) {
    return "auth";
  }
  if (status === 429 || /rate.?limit|too many requests|quota|resource_exhausted/.test(message)) {
    return "rate_limit";
  }
  if (name.includes("abort") || name.includes("timeout") || /timeout|timed out|deadline/.test(message)) {
    return "timeout";
  }
  if (
    /econn(refused|reset|aborted)|enotfound|etimedout|ehostunreach|network|fetch failed|socket/.test(
      `${message} ${code}`,
    )
  ) {
    return "network";
  }
  if (
    status === 400 ||
    status === 404 ||
    status === 422 ||
    /model|context length|context window|invalid request|unsupported/.test(message)
  ) {
    return "model";
  }
  return "unknown";
}

function isAbort(error: unknown, signal: unknown): boolean {
  if (signal instanceof AbortSignal && signal.aborted) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    return name === "AbortError";
  }
  return false;
}

function attribution(): { origin: UsageOrigin; sessionId?: string; routineName?: string } {
  const scope = currentRunScope();
  if (scope === undefined) return { origin: "system" };
  const forced = scope.usageOrigin;
  if (forced === "system") return { origin: "system" };
  if (forced !== undefined) {
    if (forced === "routine" && scope.routineName?.trim()) {
      return { origin: "routine", routineName: scope.routineName.trim() };
    }
    if (forced === "chat") {
      const sessionId = scope.chatSessionId?.trim() || scope.sessionId?.trim();
      return { origin: "chat", ...(sessionId !== undefined ? { sessionId } : {}) };
    }
    return { origin: forced };
  }
  if (scope.worker === true) return { origin: "subagent" };
  const routineName = scope.routineName?.trim();
  if (routineName !== undefined && routineName !== "") {
    return { origin: "routine", routineName };
  }
  const sessionId = scope.chatSessionId?.trim() || scope.sessionId?.trim();
  if (sessionId !== undefined && sessionId !== "") {
    return { origin: "chat", sessionId };
  }
  return { origin: "system" };
}

function recordAttempt(
  ctx: UsageContext,
  origin: ReturnType<typeof attribution>,
  outcome: UsageOutcome,
  tokens: CapturedTokens,
  error?: unknown,
): void {
  try {
    const now = new Date();
    appendUsage(ctx.dataDir, {
      at: now.toISOString(),
      day: localDay(now),
      ...origin,
      provider: ctx.provider,
      model: ctx.modelId,
      outcome,
      ...(outcome !== "ok" && error !== undefined ? { errorClass: classifyError(error) } : {}),
      ...tokens,
    });
  } catch {
    // Usage accounting must never break a model call or a stream.
  }
}

const ZERO_TOKENS: CapturedTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/** Wraps a provider model to record one ledger entry per request without altering output. */
export function withUsageCapture(model: LanguageModel, ctx: UsageContext): LanguageModel {
  const target = model as unknown as {
    doGenerate?: (options: unknown) => Promise<unknown>;
    doStream?: (options: unknown) => Promise<unknown>;
  };

  const wrapped = new Proxy(model as unknown as object, {
    get(obj, prop, receiver) {
      if (prop === "doGenerate" && typeof target.doGenerate === "function") {
        return async (options: unknown): Promise<unknown> => {
          const origin = attribution();
          const signal = (options as { abortSignal?: unknown } | undefined)?.abortSignal;
          try {
            const result = await target.doGenerate!(options);
            const usage = (result as { usage?: unknown } | null)?.usage;
            const finish = (result as { finishReason?: unknown } | null)?.finishReason;
            if (finishFailed(finish)) recordAttempt(ctx, origin, "error", readUsage(usage));
            else recordAttempt(ctx, origin, "ok", readUsage(usage));
            return result;
          } catch (error) {
            const outcome: UsageOutcome = isAbort(error, signal) ? "aborted" : "error";
            recordAttempt(ctx, origin, outcome, ZERO_TOKENS, error);
            throw error;
          }
        };
      }
      if (prop === "doStream" && typeof target.doStream === "function") {
        return async (options: unknown): Promise<unknown> => {
          const origin = attribution();
          const signal = (options as { abortSignal?: unknown } | undefined)?.abortSignal;
          let result: unknown;
          try {
            result = await target.doStream!(options);
          } catch (error) {
            const outcome: UsageOutcome = isAbort(error, signal) ? "aborted" : "error";
            recordAttempt(ctx, origin, outcome, ZERO_TOKENS, error);
            throw error;
          }
          const source = (result as { stream?: unknown } | null)?.stream;
          if (
            typeof source !== "object" ||
            source === null ||
            typeof (source as { getReader?: unknown }).getReader !== "function"
          ) {
            recordAttempt(ctx, origin, "ok", ZERO_TOKENS);
            return result;
          }
          const upstream = source as ReadableStream<Record<string, unknown>>;
          const reader = upstream.getReader();
          let recorded = false;
          let tokens = ZERO_TOKENS;
          let streamError: unknown;
          let finishReason: unknown;
          let finishSeen = false;
          const finish = (outcome: UsageOutcome, error?: unknown): void => {
            if (recorded) return;
            recorded = true;
            recordAttempt(ctx, origin, outcome, tokens, error);
          };
          const stream = new ReadableStream<Record<string, unknown>>({
            async pull(controller) {
              try {
                const next = await reader.read();
                if (next.done) {
                  controller.close();
                  const outcome: UsageOutcome =
                    streamError !== undefined || finishFailed(finishReason)
                      ? "error"
                      : isAbort(undefined, signal) && !finishSeen
                        ? "aborted"
                        : "ok";
                  recorded ||= outcome === "ok" && (finishReason as { raw?: unknown } | undefined)?.raw === SAME_ANSWER;
                  finish(outcome, streamError);
                  return;
                }
                const part = next.value;
                if (part["type"] === "finish") {
                  finishSeen = true;
                  tokens = readUsage(part["usage"]);
                  finishReason = part["finishReason"];
                } else if (part["type"] === "error") {
                  streamError = part["error"];
                }
                controller.enqueue(part);
              } catch (error) {
                const outcome: UsageOutcome = isAbort(error, signal) ? "aborted" : "error";
                finish(outcome, error);
                controller.error(error);
              }
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } catch {
                // The upstream stream may already be closed or errored.
              }
              finish("aborted");
            },
          });
          return { ...(result as Record<string, unknown>), stream };
        };
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  return wrapped as LanguageModel;
}
