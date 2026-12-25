// A turn failure, told to the person: a short, redacted line of the provider's own text, a code
// that drives titles, icons and actions, and the outputs available.
import { redact } from "../logger.js";
import { TurnInactivityError } from "./turn-liveness.js";

export type TurnErrorCode = "timeout" | "network" | "auth" | "rate_limit" | "model" | "free_model" | "server" | "unknown";

/** What the person can do: retry the same request, or change the model. */
export type TurnErrorAction = "retry" | "model";

const profileFailures = new WeakSet<object>();

export function markProfileFailure(error: unknown): void {
  if (error instanceof Error) profileFailures.add(error);
}

export interface TurnError {
  profileFailure?: boolean;
  kind: "error";
  code: TurnErrorCode;
  /** The provider's short single-line reason, or a generic phrase when it gave none. */
  message: string;
  /** Worth retrying without changing anything: it was the path, not the request. */
  retryable: boolean;
  actions: TurnErrorAction[];
}

const MESSAGES: Partial<Record<TurnErrorCode, string>> = {
  timeout: "The server took too long to respond.",
  network: "Could not connect to the server.",
  auth: "The provider rejected the credential.",
  rate_limit: "The provider reached its usage limit.",
  model: "The configured model is not available.",
  server: "The model provider failed with a server error.",
  unknown: "The turn could not be completed.",
};

/** The first match wins: a "connect timeout" is a deadline, not a broken DNS. */
const MATCHERS: ReadonlyArray<readonly [TurnErrorCode, RegExp]> = [
  ["timeout", /timeout|timed out|etimedout|no activity|sin actividad/i],
  ["auth", /\b(?:401|403)\b|unauthorized|authentication|invalid api key|incorrect api key|api_key_expired/i],
  ["rate_limit", /\b429\b|rate limit|too many requests|usage limit|quota|freeusagelimit/i],
  ["network", /econnreset|econnrefused|enotfound|eai_again|fetch failed|cannot connect|network|socket hang ?up|getaddrinfo/i],
  ["model", /no model|model not found|unknown model|invalid model|model .*(?:not|does not) exist/i],
  ["server", /\b5\d{2}\b|internal server error|bad gateway|service unavailable|overloaded|server error|upstream/i],
];

/** The reason as given by the provider, trimmed: it is shown, not interpreted. */
export function providerText(err: unknown): string {
  const body = (err as { responseBody?: unknown }).responseBody;
  if (typeof body === "string" && body.trim() !== "") {
    try {
      const parsed = JSON.parse(body) as { error?: { message?: unknown } };
      const nested = parsed.error?.message;
      if (typeof nested === "string" && nested.trim() !== "") return nested.slice(0, 300);
    } catch {
      // Not JSON: the text is shown as is, trimmed.
    }
    return body.slice(0, 300);
  }
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function shortProviderText(text: string): string {
  return redact(text).replace(/\s+/g, " ").trim().slice(0, 135).trim();
}

function build(code: TurnErrorCode, message?: string): TurnError {
  const retryable = code === "timeout" || code === "network" || code === "rate_limit" || code === "server";
  const actions: TurnErrorAction[] = code === "auth" || code === "model" ? ["model"] : ["retry", "model"];
  return { kind: "error", code, message: message ?? MESSAGES[code] ?? MESSAGES.unknown ?? "", retryable, actions };
}

function classify(raw: string, message: string): TurnError {
  for (const [code, pattern] of MATCHERS) if (pattern.test(raw)) return build(code, message || undefined);
  return build("unknown", message || undefined);
}

/** A failure text, whether from an error or a routine run message. */
export function classifyTurnErrorText(text: string): TurnError {
  const raw = (text ?? "").trim();
  return classify(raw, shortProviderText(raw));
}

export function classifyTurnError(err: unknown): TurnError {
  if (err instanceof TurnInactivityError) return build("timeout", "The turn went inactive and was cut.");
  const message = providerText(err);
  const body = (err as { responseBody?: unknown } | null)?.responseBody;
  const raw = typeof body === "string" ? `${body}\n${message}` : message;
  const event = classify(raw, shortProviderText(message));
  if (err instanceof Error && profileFailures.has(err)) event.profileFailure = true;
  return event;
}
