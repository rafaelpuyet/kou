import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { processEnv } from "../env.js";
import { resolveCredential, type ResolvedCredential } from "./credentials.js";
import {
  credentialsFor,
  loadProvidersCatalog,
  MODELS_TIMEOUT_MS,
  urlWithinBase,
  withEnvHeaders,
  type ProviderContext,
  type ProviderOptions,
  type ProviderResult,
} from "./provider-catalog.js";
import {
  boundFetch,
  opencodeFetch,
  redirectErrorFetch,
  responsesFetch,
} from "./provider-fetch.js";
import { resolveProviderPlan } from "./provider-plan.js";

export function createProvider(opts: ProviderOptions, ctx: ProviderContext = {}): ProviderResult {
  const plan = resolveProviderPlan(opts, ctx);
  const binding = plan.binding;
  const ambientEnv = ctx.env ?? processEnv();
  const sdkKey =
    plan.apiKey !== "" ? plan.apiKey : binding === undefined ? undefined : "managed-by-credential-source";
  const wrap = (inner: typeof fetch | undefined): typeof fetch | undefined =>
    binding !== undefined
      ? boundFetch(binding, inner, ambientEnv)
      : ctx.redirectError === true
        ? redirectErrorFetch(inner)
        : inner;
  let lm: LanguageModel;
  if (plan.kind === "openai-responses") {
    // The Codex subscription speaks the responses dialect on its own endpoint: it is the
    // same OpenAI client with another path and the session headers.
    const p = createOpenAI({
      baseURL: plan.baseURL === "" ? undefined : plan.baseURL,
      apiKey: sdkKey,
      headers: plan.headers,
      fetch: wrap(responsesFetch(plan.baseURL, plan.headers)),
    });
    lm = p.responses(plan.modelId);
  } else if (plan.kind === "openai") {
    const p = createOpenAI({
      baseURL: plan.baseURL === "" ? undefined : plan.baseURL,
      apiKey: sdkKey,
      headers: plan.headers,
      fetch: wrap(opencodeFetch(plan.baseURL, plan.headers)),
    });
    lm = p.chat(plan.modelId);
  } else {
    const p = createOpenAICompatible({
      name: plan.provider,
      baseURL: plan.baseURL,
      apiKey: sdkKey,
      headers: plan.headers,
      fetch: wrap(opencodeFetch(plan.baseURL, plan.headers)),
      supportsMultiPartToolContent: true,
    });
    lm = p.chatModel(plan.modelId);
  }
  return {
    kind: plan.kind,
    model: lm,
    provider: plan.provider,
    modelId: plan.modelId,
    baseURL: plan.baseURL,
    apiKeyEnv: plan.apiKeyEnv,
    headers: plan.headers,
  };
}

export interface CatalogModel {
  id: string;
  /** Context window in tokens, when the provider publishes it. */
  context?: number;
  /** Accepts images as input. */
  images?: boolean;
  /** Accepts audio as input. */
  audio?: boolean;
  /** Accepts video as input. */
  video?: boolean;
  /** Accepts PDF documents as input. */
  documents?: boolean;
  /** Accepts a reasoning level. */
  reasoning?: boolean;
}

/** Input modalities the active model accepts. Absent metadata means text-only. */
export interface ModelCapabilities {
  vision: boolean;
  audio: boolean;
  video: boolean;
  documents?: boolean;
}

export const NO_MODEL_CAPABILITIES: ModelCapabilities = {
  vision: false,
  audio: false,
  video: false,
};

/** Reads capabilities from provider metadata; a model without metadata is treated as text-only. */
export function modelCapabilities(model: CatalogModel | undefined): ModelCapabilities {
  if (model === undefined) return { ...NO_MODEL_CAPABILITIES };
  return {
    vision: model.images === true,
    audio: model.audio === true,
    video: model.video === true,
    ...(model.documents === true ? { documents: true } : {}),
  };
}

/** Looks up the active model's metadata in its provider catalog; any failure means text-only. */
export async function resolveModelCapabilities(
  opts: ProviderOptions,
  ctx: ProviderContext = {},
): Promise<ModelCapabilities> {
  try {
    const plan = resolveProviderPlan(opts, ctx);
    const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
    const name = "__active_model__";
    const keyName = plan.apiKeyEnv ?? "API_KEY";
    let bound: ResolvedCredential | undefined;
    let env: NodeJS.ProcessEnv;
    if (plan.binding !== undefined) {
      bound = await resolveCredential(plan.binding.provider);
      if (bound === undefined || bound.apiKey.trim() === "") return { ...NO_MODEL_CAPABILITIES };
      if (
        plan.binding.synchronized &&
        (bound.baseURL ?? "").trim() !== "" &&
        !urlWithinBase(plan.baseURL, bound.baseURL as string)
      ) {
        return { ...NO_MODEL_CAPABILITIES };
      }
      env = { ...(ctx.env ?? processEnv()), ...bound.env };
    } else {
      env = {
        ...(ctx.env ?? processEnv()),
        ...(plan.apiKey !== "" ? { [keyName]: plan.apiKey } : {}),
      };
    }
    const effectiveKeyEnv = bound?.apiKeyEnv ?? keyName;
    const headers = plan.binding?.headersTemplate ?? plan.headers;
    const models = await fetchCatalog(name, {
      ...ctx,
      useRegistry: false,
      env,
      ...(bound !== undefined ? { redirectError: true } : {}),
      catalog: {
        ...catalog,
        [name]: {
          api: "openai-completions",
          baseURL: plan.baseURL,
          apiKeyEnv:
            bound !== undefined || plan.apiKey !== "" || plan.apiKeyEnv !== undefined
              ? effectiveKeyEnv
              : "",
          ...(headers !== undefined ? { headers } : {}),
        },
      },
    });
    const wanted = opts.model.trim();
    return modelCapabilities(models.find((m) => m.id === plan.modelId || m.id === wanted));
  } catch {
    return { ...NO_MODEL_CAPABILITIES };
  }
}

/** The provider's full catalog: ids and, when sent, their capabilities. Anything not
 * in the response is deliberately absent - the phone shows less, never a lie. */
export async function fetchCatalog(
  name: string,
  ctx: ProviderContext = {},
): Promise<CatalogModel[]> {
  const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
  const entry = catalog[name];
  if (entry === undefined) return [];
  if (entry.models !== undefined && entry.models.length > 0) {
    return entry.models.map((id) => ({ id }));
  }
  const base = entry.baseURL.trim().replace(/\/+$/, "");
  if (base === "") return [];
  let credentials: { env: Record<string, string | undefined>; resolved?: ResolvedCredential };
  try {
    credentials = await credentialsFor(name, ctx);
  } catch {
    return [];
  }
  const env = credentials.env;
  const resolved = credentials.resolved;
  if (resolved?.synchronized === true && !urlWithinBase(`${base}/models`, resolved.baseURL ?? "")) return [];
  const noRedirect = resolved !== undefined || ctx.redirectError === true;
  const key = resolved !== undefined ? resolved.apiKey : entry.apiKeyEnv ? (env[entry.apiKeyEnv] ?? "") : "";
  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        ...(key !== "" ? { authorization: `Bearer ${key}` } : {}),
        ...(withEnvHeaders(entry.headers, env) ?? {}),
      },
      ...(noRedirect ? { redirect: "error" as const } : {}),
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) return [];
    const out: CatalogModel[] = [];
    for (const raw of body.data) {
      if (typeof raw !== "object" || raw === null) continue;
      const m = raw as Record<string, unknown>;
      const id = m["id"];
      if (typeof id !== "string" || id.trim() === "") continue;
      // Providers publish modalities in two ways: OpenRouter uses
      // `architecture.input_modalities` with names (`image`, `audio`, `video`) and opencode zen uses
      // `modalities.input` with MIME types (`image/png`, `video/mp4`, `audio/wav`). Both are read.
      const arch = m["architecture"] as Record<string, unknown> | undefined;
      const modern = m["modalities"] as Record<string, unknown> | undefined;
      const declared = [
        ...(Array.isArray(arch?.["input_modalities"]) ? (arch["input_modalities"] as unknown[]) : []),
        ...(Array.isArray(modern?.["input"]) ? (modern["input"] as unknown[]) : []),
      ]
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase());
      const accepts = (kind: string) => declared.some((v) => v === kind || v.startsWith(`${kind}/`));
      const acceptsDocuments = accepts("file") || accepts("document") || accepts("application/pdf");
      const params = Array.isArray(m["supported_parameters"])
        ? (m["supported_parameters"] as unknown[])
        : [];
      const context =
        typeof m["context_length"] === "number"
          ? m["context_length"]
          : typeof m["context_window"] === "number"
            ? m["context_window"]
            : undefined;
      out.push({
        id,
        ...(context !== undefined ? { context } : {}),
        ...(accepts("image") ? { images: true } : {}),
        ...(accepts("audio") ? { audio: true } : {}),
        ...(accepts("video") ? { video: true } : {}),
        ...(acceptsDocuments ? { documents: true } : {}),
        ...(params.includes("reasoning") ? { reasoning: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}
