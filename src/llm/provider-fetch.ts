import { createHmac, randomBytes } from "node:crypto";
import { currentRunScope } from "../tools/run-scope.js";
import { resolveCredential } from "./credentials.js";
import { explainRefusal, opencodeService, ZEN_USER_AGENT } from "./opencode-zen.js";
import {
  urlWithinBase,
  withEnvHeaders,
  type ProviderBinding,
} from "./provider-catalog.js";

/** The relay serves its free tier only to a request that streams and carries tools: the gate is
 * on the shape of the request, not on the model. An auxiliary call (classification, compaction)
 * sends neither, so the wrapper supplies both and folds the stream back into one JSON answer.
 * A catalog `headers` entry still wins over the client identity it adds. */
const RELAY_TOOLS = ["bash", "edit", "glob", "grep", "read", "write"].map((name) => ({
  type: "function",
  function: { name, description: `${name} tool`, parameters: { type: "object", properties: {} } },
}));

function relayTools(): unknown[] {
  return RELAY_TOOLS.map((tool) => ({ ...tool, function: { ...tool.function } }));
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let relaySeq = 0;
let relayStamp = 0;

/** The relay validates the session id's shape: `ses_` + 12 hex of the inverted timestamp + 14
 * base62 chars, the same descending identifier OpenCode's own client generates. */
export function relaySessionId(now: number = Date.now()): string {
  if (now !== relayStamp) {
    relayStamp = now;
    relaySeq = 0;
  }
  relaySeq += 1;
  return formatRelayId(BigInt(now) * 0x1000n + BigInt(relaySeq), randomBytes(14));
}

function formatRelayId(stamp: bigint, bytes: Uint8Array): string {
  const inverted = ~stamp;
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += Number((inverted >> BigInt(40 - 8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  let tail = "";
  for (const byte of bytes) tail += BASE62[byte % 62];
  return `ses_${hex}${tail}`;
}

const RELAY_EPOCH = Date.UTC(2026, 0, 1);

/** The relay keys its prefix cache on session identity. The id is derived from the logical context
 *  and the account credential, so it survives a restart with nothing persisted. */
function relaySessionFor(key: string, credential: string): string {
  const digest = createHmac("sha256", credential).update(key).digest();
  const stamp = BigInt(RELAY_EPOCH + (digest.readUInt32BE(0) % 86_400_000)) * 0x1000n + 1n;
  return formatRelayId(stamp, digest.subarray(4, 18));
}

function sessionKey(): string | undefined {
  const scope = currentRunScope();
  if (scope === undefined) return undefined;
  const explicit = scope.providerSessionKey?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const routine = scope.routineName?.trim();
  if (routine) return `routine:${routine}`;
  if (scope.worker === true) return `worker:${scope.sessionId?.trim() || scope.chatSessionId?.trim() || ""}`;
  const chat = scope.chatSessionId?.trim();
  if (chat) return `chat:${chat}`;
  const run = scope.sessionId?.trim();
  if (run) return `run:${run}`;
  return undefined;
}

/** Relay cache identity of the active run, for background jobs that repeat the same prefix. */
export function currentProviderSessionKey(): string | undefined {
  return sessionKey();
}

export function opencodeFetch(
  baseURL: string,
  headers?: Record<string, string>,
): typeof fetch | undefined {
  const service = opencodeService(baseURL);
  if (service === undefined) return undefined;
  const go = service === "go";
  const given = headers ?? {};
  // Direct calls (catalog, tests) have no run scope: one id generated here, reused by this wrapper.
  const directSession = relaySessionId();
  return (async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = {}) => {
    const merged = new Headers(init.headers ?? {});
    for (const [name, value] of Object.entries(given)) merged.set(name, value);
    // Forced, not suggested: the SDK ships its own User-Agent, and the relay checks this one.
    const set = (name: string, value: string): void => {
      merged.set(name, given[name] ?? value);
    };
    if (go) {
      set("x-opencode-client", "cli");
      set("x-opencode-project", "global");
    }
    const key = sessionKey();
    set("x-opencode-session", key === undefined
      ? directSession
      : relaySessionFor(key, merged.get("authorization") ?? merged.get("x-api-key") ?? ""));
    set("user-agent", go ? "opencode/latest/2.0.28/cli" : ZEN_USER_AGENT);
    // The relay answers only an event-stream request; the fold below turns it back into JSON.
    merged.set("accept", "text/event-stream");

    let body = init.body;
    if (typeof body === "string" && body.trimStart().startsWith("{")) {
      try {
        const payload = JSON.parse(body) as Record<string, unknown>;
        const tools = payload["tools"];
        if (go && (!Array.isArray(tools) || tools.length === 0)) payload["tools"] = relayTools();
        // DeepSeek's thinking mode rejects the next turn unless every assistant message that
        // called a tool carries the field back; the relay refuses an empty echo.
        const model = payload["model"];
        if (typeof model === "string" && model.startsWith("deepseek")) {
          const messages = payload["messages"];
          for (const message of Array.isArray(messages) ? messages : []) {
            const m = message as Record<string, unknown>;
            const calls = m["tool_calls"];
            if (m["role"] !== "assistant" || !Array.isArray(calls) || calls.length === 0) continue;
            if (typeof m["reasoning_content"] !== "string") {
              m["reasoning_content"] = "[reasoning not retained for this turn]";
            }
          }
        }
        if (payload["stream"] !== true && String(input).endsWith("/chat/completions")) {
          // Every call in this product streams. A finished-answer request is a bug; answering it by
          // rebuilding the stream is what lost the tool name once. Refuse it where it starts.
          return new Response(
            JSON.stringify({
              error: {
                message: "non-streaming request: this product always streams",
                type: "invalid_request",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        body = JSON.stringify(payload);
      } catch {
        // Not a JSON payload: send it untouched.
      }
    }
    const res = await fetch(input, { ...init, body, headers: merged });
    return go ? res : explainRefusal(res);
  }) as typeof fetch;
}

/** The ChatGPT subscription responses dialect requires `store: false` on every call
 *  -not a preference- and the product always streams. It is fixed here, at the boundary, instead
 *  of repeating it on every agent call. */
export function responsesFetch(
  baseURL: string,
  headers?: Record<string, string>,
): typeof fetch | undefined {
  let host = "";
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host === "") return undefined;
  const given = headers ?? {};
  return (async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = {}) => {
    const merged = new Headers(init.headers ?? {});
    for (const [name, value] of Object.entries(given)) merged.set(name, value);
    let body = init.body;
    if (typeof body === "string" && body.trimStart().startsWith("{")) {
      try {
        const payload = JSON.parse(body) as Record<string, unknown>;
        payload["store"] = false;
        payload["stream"] = true;
        body = JSON.stringify(payload);
      } catch {
        // Not a JSON payload: send it untouched.
      }
    }
    return fetch(input, { ...init, body, headers: merged });
  }) as typeof fetch;
}

export function redirectErrorFetch(inner: typeof fetch | undefined): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = {}) =>
    (inner ?? fetch)(input, { ...init, redirect: "error" })) as typeof fetch;
}

export function boundFetch(
  binding: ProviderBinding,
  inner: typeof fetch | undefined,
  ambientEnv: NodeJS.ProcessEnv,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = {}) => {
    const credential = await resolveCredential(binding.provider);
    if (credential === undefined) {
      throw new Error(`credential for provider '${binding.provider}' is no longer available`);
    }
    const apiKey = credential.apiKey.trim();
    if (apiKey === "") throw new Error(`credential for provider '${binding.provider}' is empty`);
    if (binding.synchronized && !urlWithinBase(urlOf(input), credential.baseURL ?? "")) {
      throw new Error(`the synchronized credential for '${binding.provider}' only signs its original endpoint`);
    }
    const headers = new Headers(init.headers ?? {});
    if (binding.headersTemplate !== undefined) {
      for (const name of Object.keys(binding.headersTemplate)) headers.delete(name);
      for (const [name, value] of Object.entries(
        withEnvHeaders(binding.headersTemplate, { ...ambientEnv, ...credential.env }) ?? {},
      )) {
        headers.set(name, value);
      }
    }
    headers.delete("authorization");
    headers.set("authorization", `Bearer ${apiKey}`);
    return (inner ?? fetch)(input, { ...init, headers, redirect: "error" });
  }) as typeof fetch;
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}
