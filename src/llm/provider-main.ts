import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { processEnv } from "../env.js";
import { resolveCredential, type ResolvedCredential } from "./credentials.js";
import {
  loadProvidersCatalog,
  publishedModelRows,
  maySign,
  splitModelId,
  type ProviderContext,
  type ProviderOptions,
  type ProviderResult,
} from "./provider-catalog.js";
import { chosenClient, clientDisabled, clientModel, clientModels } from "./native/access.js";
import type { NativeClient } from "./native/client.js";
import { MODEL_REASONING_LEVELS } from "./model-profiles.js";
import { isFreeModel, servedModels } from "./opencode-zen.js";
import {
  boundFetch,
  opencodeFetch,
  redirectErrorFetch,
  responsesFetch,
} from "./provider-fetch.js";
import { resolveProviderPlan } from "./provider-plan.js";

/** The official client that answers a reference. A provider of the installation with that name wins. */
export function officialClientFor(opts: ProviderOptions, ctx: ProviderContext = {}): NativeClient | undefined {
  if (opts.name || opts.baseURL || opts.apiKey) return undefined;
  const { prefix } = splitModelId(opts.model);
  const client = chosenClient(prefix);
  return client === undefined || (ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd))[client.id] !== undefined ? undefined : client;
}

export function createProvider(opts: ProviderOptions, ctx: ProviderContext = {}): ProviderResult {
  const client = officialClientFor(opts, ctx);
  if (client !== undefined) {
    const { id } = splitModelId(opts.model);
    return { kind: "official-client", model: clientModel(client, id), provider: client.id, modelId: id, baseURL: "" };
  }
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
  /** Reasoning levels the provider publishes for this model, from less to more. */
  reasoningLevels?: string[];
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

/** What an official client says about its models; undefined when it is off or could not say. */
export async function officialClientCatalog(client: NativeClient): Promise<CatalogModel[] | undefined> {
  if (clientDisabled(client) !== undefined) return undefined;
  return (await clientModels(client))?.map(({ id, context, images, reasoningLevels = [] }) => {
    const levels = MODEL_REASONING_LEVELS.filter((level) => reasoningLevels.includes(level));
    return {
      id,
      ...(context !== undefined ? { context } : {}),
      ...(images !== undefined ? { images } : {}),
      ...(levels.length > 0 ? { reasoning: true, reasoningLevels: levels } : {}),
    };
  });
}

const CAPABILITY_ATTEMPTS = 3;
const CAPABILITY_RETRY_DELAY_MS = 200;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Looks up what the provider publishes about one model; undefined when it cannot be asked or does not list it. */
export async function resolveModelMetadata(
  opts: ProviderOptions,
  ctx: ProviderContext = {},
): Promise<CatalogModel | undefined> {
  try {
    const client = officialClientFor(opts, ctx);
    if (client !== undefined) {
      const { id } = splitModelId(opts.model);
      return (await officialClientCatalog(client))?.find((model) => model.id === id);
    }
    const plan = resolveProviderPlan(opts, ctx);
    const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
    const name = "__active_model__";
    const keyName = plan.apiKeyEnv ?? "API_KEY";
    let bound: ResolvedCredential | undefined;
    let env: NodeJS.ProcessEnv;
    if (plan.binding !== undefined) {
      bound = await resolveCredential(plan.binding.provider);
      if (bound === undefined || bound.apiKey.trim() === "") return undefined;
      if (!maySign(bound, plan.baseURL, plan.binding.endpointBound)) return undefined;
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
          ...(catalog[plan.provider]?.modelsQuery !== undefined
            ? { modelsQuery: catalog[plan.provider]!.modelsQuery }
            : {}),
        },
      },
    };
    const wanted = opts.model.trim();
    for (let attempt = 0; attempt < CAPABILITY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(CAPABILITY_RETRY_DELAY_MS);
      const models = await requestCatalog(name, probeCtx);
      if (models === undefined) continue;
      return models.find((m) => m.id === plan.modelId || m.id === wanted);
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
  if (entry.baseURL.trim() === "") return [];
  const published = await publishedModelRows(name, ctx);
  if (published === undefined) return undefined;
  const { base, rows } = published;
  const out: CatalogModel[] = [];
  for (const raw of servedModels(base, rows)) {
    if (typeof raw !== "object" || raw === null) continue;
    const m = raw as Record<string, unknown>;
    const id = m["id"] ?? m["slug"];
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
    const levels = publishedReasoningLevels(m);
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
      ...(params.includes("reasoning") || levels.length > 0 ? { reasoning: true } : {}),
      ...(levels.length > 0 ? { reasoningLevels: levels } : {}),
      ...(isFreeModel(base, m) ? { free: true } : {}),
    });
  }
  return out;
}

/** The levels a published row declares; ones the product cannot request are left out. */
function publishedReasoningLevels(row: Record<string, unknown>): string[] {
  const reasoning = row["reasoning"] as { supported_efforts?: unknown } | undefined;
  const capabilities = row["capabilities"] as { reasoning?: { effort?: unknown } } | undefined;
  const declared = [
    reasoning?.supported_efforts,
    capabilities?.reasoning?.effort,
    row["supported_reasoning_levels"],
  ].find(Array.isArray) as unknown[] | undefined;
  const names = (declared ?? []).map((level) =>
    typeof level === "object" && level !== null ? (level as { effort?: unknown }).effort : level,
  );
  return MODEL_REASONING_LEVELS.filter((level) => names.includes(level));
}
