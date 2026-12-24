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
import { isFreeModel, opencodeService, servedModels, ZEN_USER_AGENT } from "./opencode-zen.js";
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
  /** The provider publishes it at no price. */
  free?: boolean;
}

/** Input modalities the active model accepts. A field absent is unknown: try it optimistically. */
export interface ModelCapabilities {
  vision?: boolean;
  audio?: boolean;
  video?: boolean;
  documents?: boolean;
}

export const NO_MODEL_CAPABILITIES: ModelCapabilities = {
  vision: false,
  audio: false,
  video: false,
  documents: false,
};

export const UNKNOWN_MODEL_CAPABILITIES: ModelCapabilities = {};

/** Reads capabilities from provider metadata; no declared modalities means unknown. */
export function modelCapabilities(model: CatalogModel | undefined): ModelCapabilities | undefined {
  if (model === undefined) return undefined;
  const declared = [model.images, model.audio, model.video, model.documents].some(
    (value) => typeof value === "boolean",
  );
  if (!declared) return undefined;
  return {
    vision: model.images === true,
    audio: model.audio === true,
    video: model.video === true,
    documents: model.documents === true,
  };
}

const CAPABILITY_ATTEMPTS = 3;
const CAPABILITY_RETRY_DELAY_MS = 200;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Looks up the active model's metadata; an unreachable catalog or missing metadata is unknown. */
export async function resolveModelCapabilities(
  opts: ProviderOptions,
  ctx: ProviderContext = {},
): Promise<ModelCapabilities | undefined> {
  try {
    const plan = resolveProviderPlan(opts, ctx);
    const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
    const name = "__active_model__";
    const keyName = plan.apiKeyEnv ?? "API_KEY";
    let bound: ResolvedCredential | undefined;
    let env: NodeJS.ProcessEnv;
    if (plan.binding !== undefined) {
      bound = await resolveCredential(plan.binding.provider);
      if (bound === undefined || bound.apiKey.trim() === "") return undefined;
      if (
        plan.binding.synchronized &&
        (bound.baseURL ?? "").trim() !== "" &&
        !urlWithinBase(plan.baseURL, bound.baseURL as string)
      ) {
        return undefined;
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
    const probeCtx: ProviderContext = {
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
    };
    const wanted = opts.model.trim();
    for (let attempt = 0; attempt < CAPABILITY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(CAPABILITY_RETRY_DELAY_MS);
      const models = await requestCatalog(name, probeCtx);
      if (models === undefined) continue;
      return modelCapabilities(models.find((m) => m.id === plan.modelId || m.id === wanted));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The provider's full catalog: ids and, when sent, their capabilities. Anything not
 *  in the response is deliberately absent - the phone shows less, never a lie. */
export async function fetchCatalog(
  name: string,
  ctx: ProviderContext = {},
): Promise<CatalogModel[]> {
  return (await requestCatalog(name, ctx)) ?? [];
}

/** Fetches and maps one catalog; undefined means the endpoint could not be asked. */
async function requestCatalog(
  name: string,
  ctx: ProviderContext = {},
): Promise<CatalogModel[] | undefined> {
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
    return undefined;
  }
  const env = credentials.env;
  const resolved = credentials.resolved;
  if (resolved?.synchronized === true && !urlWithinBase(`${base}/models`, resolved.baseURL ?? "")) {
    return undefined;
  }
  const noRedirect = resolved !== undefined || ctx.redirectError === true;
  const key = resolved !== undefined ? resolved.apiKey : entry.apiKeyEnv ? (env[entry.apiKeyEnv] ?? "") : "";
  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        ...(opencodeService(base) === "zen" ? { "user-agent": ZEN_USER_AGENT } : {}),
        ...(key !== "" ? { authorization: `Bearer ${key}` } : {}),
        ...(withEnvHeaders(entry.headers, env) ?? {}),
      },
      ...(noRedirect ? { redirect: "error" as const } : {}),
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) return undefined;
    const out: CatalogModel[] = [];
    for (const raw of servedModels(base, body.data)) {
      if (typeof raw !== "object" || raw === null) continue;
      const m = raw as Record<string, unknown>;
      const id = m["id"];
      if (typeof id !== "string" || id.trim() === "") continue;
      // Providers publish modalities in two ways: OpenRouter uses
      // `architecture.input_modalities` with names (`image`, `audio`, `video`) and opencode zen uses
      // `modalities.input` with MIME types (`image/png`, `video/mp4`, `audio/wav`). Both are read.
      const arch = m["architecture"] as Record<string, unknown> | undefined;
      const modern = m["modalities"] as Record<string, unknown> | undefined;
      const legacyList = Array.isArray(arch?.["input_modalities"])
        ? (arch["input_modalities"] as unknown[])
        : undefined;
      const modernList = Array.isArray(modern?.["input"])
        ? (modern["input"] as unknown[])
        : undefined;
      const declared = [...(legacyList ?? []), ...(modernList ?? [])]
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase());
      const accepts = (kind: string) => declared.some((v) => v === kind || v.startsWith(`${kind}/`));
      const acceptsDocuments = accepts("file") || accepts("document") || accepts("application/pdf");
      const hasModalities = legacyList !== undefined || modernList !== undefined;
      const params = Array.isArray(m["supported_parameters"])
        ? (m["supported_parameters"] as unknown[])
        : [];
      const limit = m["limit"] as Record<string, unknown> | undefined;
      const context = [m["context_length"], m["context_window"], limit?.["context"]].find(
        (value): value is number => typeof value === "number",
      );
      out.push({
        id,
        ...(context !== undefined ? { context } : {}),
        ...(hasModalities
          ? {
              images: accepts("image"),
              audio: accepts("audio"),
              video: accepts("video"),
              documents: acceptsDocuments,
            }
          : {}),
        ...(params.includes("reasoning") ? { reasoning: true } : {}),
        ...(isFreeModel(base, m) ? { free: true } : {}),
      });
    }
    return out;
  } catch {
    return undefined;
  }
}
