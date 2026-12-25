// Global decision model: one `{provider, model}` setting, a plain JSON POST to the provider's
// `systemone` endpoint and a short validated `{model, answers}` reply.
import { processEnv } from "../env.js";
import { redact } from "../logger.js";
import { resolveCredential } from "./credentials.js";
import { opencodeService } from "./opencode-zen.js";
import { resolveProviderPlan } from "./provider-plan.js";
import {
  withEnvHeaders,
  urlWithinBase,
  type ProviderContext,
} from "./provider-catalog.js";

export interface DecisionModel {
  provider: string;
  model: string;
}

export interface DecisionRequest {
  state: string;
  questions: Record<string, unknown>;
}

export interface DecisionAnswer {
  model: string;
  answers: Record<string, unknown>;
}

export const EMPTY_DECISION_MODEL: DecisionModel = { provider: "", model: "" };
export const DECISION_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeDecisionModel(raw: unknown): DecisionModel {
  if (!isRecord(raw)) return { ...EMPTY_DECISION_MODEL };
  return {
    provider: typeof raw["provider"] === "string" ? raw["provider"].trim() : "",
    model: typeof raw["model"] === "string" ? raw["model"].trim() : "",
  };
}

/** Endpoint derived from a provider base URL: Zen moves `/openai/` to `/systemone/` and every
 *  provider appends `/systemone` to its API base. */
export function decisionEndpointFor(baseURL: string): string {
  const base = baseURL.trim().replace(/\/+$/, "");
  if (base === "") return "";
  if (opencodeService(base) === "zen") {
    try {
      const url = new URL(base);
      const segments = url.pathname.split("/");
      const index = segments.indexOf("openai");
      if (index >= 0) {
        segments[index] = "systemone";
        url.pathname = `${segments.join("/").replace(/\/+$/, "")}/systemone`;
        return url.toString();
      }
    } catch {
      // Not a valid URL: fall through to the plain suffix.
    }
  }
  return `${base}/systemone`;
}

function shortError(text: string): string {
  const clean = redact(text).replace(/\s+/g, " ").trim();
  return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerError(status: number, body: unknown): string {
  if (isRecord(body)) {
    const error = body["error"];
    if (typeof error === "string" && error.trim() !== "") return shortError(error);
    if (isRecord(error)) {
      for (const key of ["message", "type", "code"]) {
        const value = error[key];
        if (typeof value === "string" && value.trim() !== "") return shortError(value);
      }
    }
    for (const key of ["message", "detail"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim() !== "") return shortError(value);
    }
  }
  return `Decision model request failed (HTTP ${status})`;
}

export interface RequestDecisionOptions {
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  catalogCwd?: string;
  catalog?: ProviderContext["catalog"];
}

export async function requestDecision(
  choice: DecisionModel,
  request: DecisionRequest,
  opts: RequestDecisionOptions = {},
): Promise<DecisionAnswer> {
  const provider = choice.provider.trim();
  const model = choice.model.trim();
  if (provider === "" || model === "") {
    throw new Error("No decision model is configured. Choose one in Settings → Models.");
  }
  const ctx: ProviderContext = {
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.catalogCwd !== undefined ? { catalogCwd: opts.catalogCwd } : {}),
    ...(opts.catalog !== undefined ? { catalog: opts.catalog } : {}),
  };
  let plan: ReturnType<typeof resolveProviderPlan>;
  try {
    plan = resolveProviderPlan({ model: `${provider}/${model}` }, ctx);
  } catch (err) {
    throw new Error(shortError(errorMessage(err)));
  }
  const baseURL = plan.baseURL.trim();
  if (baseURL === "") throw new Error(`No endpoint configured for provider "${provider}"`);
  let apiKey = plan.apiKey;
  let headers = plan.headers;
  if (plan.binding !== undefined) {
    let credential: Awaited<ReturnType<typeof resolveCredential>>;
    try {
      credential = await resolveCredential(plan.binding.provider);
    } catch (err) {
      throw new Error(shortError(errorMessage(err)));
    }
    if (credential === undefined || credential.apiKey.trim() === "") {
      throw new Error(`credential for provider '${plan.binding.provider}' is no longer available`);
    }
    apiKey = credential.apiKey.trim();
    if (
      plan.binding.synchronized &&
      credential.baseURL !== undefined &&
      !urlWithinBase(baseURL, credential.baseURL)
    ) {
      throw new Error(
        `the synchronized credential for '${plan.binding.provider}' only signs its original endpoint`,
      );
    }
    const boundEnv = { ...(opts.env ?? processEnv()), ...credential.env };
    const template = withEnvHeaders(plan.binding.headersTemplate, boundEnv);
    if (template !== undefined) headers = { ...(headers ?? {}), ...template };
  }
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DECISION_TIMEOUT_MS);
  const signal = opts.signal === undefined ? timeout : AbortSignal.any([opts.signal, timeout]);
  const fetchFn = opts.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(decisionEndpointFor(baseURL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(headers ?? {}),
        ...(apiKey !== "" ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, state: request.state, questions: request.questions }),
      signal,
    });
  } catch (err) {
    throw new Error(shortError(errorMessage(err)));
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    if (!res.ok) throw new Error(providerError(res.status, undefined));
    throw new Error("decision model returned an invalid response");
  }
  if (!res.ok) throw new Error(providerError(res.status, body));
  if (!isRecord(body) || !isRecord(body["answers"])) {
    throw new Error("decision model returned an invalid response");
  }
  const returnedModel =
    typeof body["model"] === "string" && body["model"].trim() !== "" ? body["model"].trim() : model;
  return { model: returnedModel, answers: body["answers"] };
}
