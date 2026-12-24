// A turn failure, told to the person: a code the app translates to its own title,
// a short phrase and the outputs available. Provider text does not travel -addresses, deadlines and
// stacks are for the log-: the thread shows what happened, not how it failed inside.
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
  /** A plain phrase, without addresses, commands or tool names. */
  message: string;
  /** Worth retrying without changing anything: it was the path, not the request. */
  retryable: boolean;
  actions: TurnErrorAction[];
}

const MESSAGES: Record<TurnErrorCode, string> = {
  timeout: "The server took too long to respond.",
  network: "Could not connect to the server.",
  auth: "The provider rejected the credential.",
  rate_limit: "The provider reached its usage limit.",
  model: "The configured model is not available.",
  free_model: "OpenCode did not accept this free model outside its own app.",
  server: "The model provider failed with a server error.",
  unknown: "The turn could not be completed.",
};

/** The first match wins: a "connect timeout" is a deadline, not a broken DNS. */
const MATCHERS: ReadonlyArray<readonly [TurnErrorCode, RegExp]> = [
  ["free_model", /refused this free model/i],
  ["timeout", /timeout|timed out|etimedout|no activity|sin actividad/i],
  ["auth", /\b(?:401|403)\b|unauthorized|authentication|invalid api key|incorrect api key|api_key_expired/i],
  ["rate_limit", /\b429\b|rate limit|too many requests|usage limit|quota/i],
  ["network", /econnreset|econnrefused|enotfound|eai_again|fetch failed|cannot connect|network|socket hang ?up|getaddrinfo/i],
  ["model", /no model|model not found|unknown model|invalid model|model .*(?:not|does not) exist/i],
  ["server", /\b5\d{2}\b|internal server error|bad gateway|service unavailable|overloaded|server error|upstream/i],
];

function build(code: TurnErrorCode, message = MESSAGES[code]): TurnError {
  const retryable = code === "timeout" || code === "network" || code === "rate_limit" || code === "server";
  const actions: TurnErrorAction[] = code === "auth" || code === "model" || code === "free_model" ? ["model"] : ["retry", "model"];
  return { kind: "error", code, message, retryable, actions };
}

/** A failure text, whether from an error or a routine run message. */
export function classifyTurnErrorText(text: string): TurnError {
  const raw = (text ?? "").trim();
  for (const [code, pattern] of MATCHERS) if (pattern.test(raw)) return build(code);
  return build("unknown");
}

export function classifyTurnError(err: unknown): TurnError {
  if (err instanceof TurnInactivityError) return build("timeout", "The turn went inactive and was cut.");
  const event = classifyTurnErrorText(err instanceof Error ? err.message : String(err));
  if (err instanceof Error && profileFailures.has(err)) event.profileFailure = true;
  return event;
}
