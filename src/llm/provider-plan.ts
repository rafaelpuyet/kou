import { processEnv } from "../env.js";
import { credentialEnv, hasCredential, hasCredentialSource, isEndpointBound } from "./credentials.js";
import {
  loadProvidersCatalog,
  normalizeBaseURL,
  splitModelId,
  withEnvHeaders,
  type ProviderBinding,
  type ProviderContext,
  type ProviderOptions,
} from "./provider-catalog.js";
import { pickKind, type ProviderKind } from "./provider-kind.js";

export interface ResolvedPlan {
  kind: ProviderKind;
  provider: string;
  modelId: string;
  baseURL: string;
  apiKey: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  binding?: ProviderBinding;
}

export function resolveProviderPlan(
  opts: ProviderOptions,
  ctx: ProviderContext = {},
): ResolvedPlan {
  const env = ctx.env ?? processEnv();
  const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
  const useRegistry = ctx.useRegistry !== false;
  const { prefix, id } = splitModelId(opts.model);
  const hasManualName = Boolean(opts.name && opts.name.trim() !== "");
  const hasManualBase = Boolean(opts.baseURL && opts.baseURL.trim() !== "");
  const hasManualKey = Boolean(opts.apiKey && opts.apiKey.trim() !== "");

  if (prefix !== undefined && catalog[prefix] !== undefined) {
    const entry = catalog[prefix];
    // The credential for that provider: a synchronized source is read again on every request
    // and never falls back to a copy from the environment or an earlier startup.
    const sourceRegistered = useRegistry && hasCredentialSource(prefix);
    const sourceActive = sourceRegistered && !hasManualKey;
    // The dialects the product speaks: chat completions and responses. Any other
    // (Anthropic messages, public Gemini) has no translator yet and is rejected with the reason.
    if (entry.api !== "openai-completions" && entry.api !== "openai-responses") {
      throw new Error(
        `provider api '${entry.api}' in entry '${prefix}' is not supported yet (future extension: native non-OpenAI endpoints)`,
      );
    }
    const entryBase = entry.baseURL.trim();
    if (
      sourceActive &&
      hasManualBase &&
      normalizeBaseURL(opts.baseURL as string) !== normalizeBaseURL(entryBase)
    ) {
      throw new Error(`the synchronized credential for '${prefix}' only signs its original endpoint`);
    }
    const baseURL = sourceActive
      ? entryBase
      : hasManualBase
        ? (opts.baseURL as string).trim()
        : entryBase;
    const scoped: Record<string, string | undefined> = sourceActive
      ? {}
      : { ...env, ...(useRegistry ? credentialEnv(prefix) : {}) };
    const effectiveKey = hasManualKey
      ? (opts.apiKey as string)
      : entry.apiKeyEnv
        ? (scoped[entry.apiKeyEnv] ?? "")
        : "";
    const effectiveName = prefix;
    const kind: ProviderKind =
      entry.api === "openai-responses"
        ? "openai-responses"
        : pickKind(hasManualName ? (opts.name as string).trim() : effectiveName, baseURL);
    const binding: ProviderBinding | undefined =
      !hasManualKey && useRegistry && hasCredential(prefix)
        ? {
            provider: prefix,
            endpointBound: isEndpointBound(prefix),
            ...(entry.headers === undefined ? {} : { headersTemplate: entry.headers }),
          }
        : undefined;
    return {
      kind,
      provider: effectiveName,
      modelId: id,
      baseURL,
      apiKey: effectiveKey,
      apiKeyEnv: entry.apiKeyEnv,
      headers: withEnvHeaders(entry.headers, scoped),
      ...(binding === undefined ? {} : { binding }),
    };
  }

  const manualName = (opts.name ?? "").trim();
  const manualBase = (opts.baseURL ?? "").trim();
  const manualKey = (opts.apiKey ?? "").trim();
  const effectiveName = manualName !== "" ? manualName : (prefix ?? "openai-compatible");
  const effectiveModelId =
    prefix !== undefined && (manualName === "" || prefix === manualName) ? id : opts.model.trim();
  const kind = pickKind(effectiveName, manualBase);
  const binding: ProviderBinding | undefined =
    !hasManualKey && useRegistry && hasCredential(effectiveName)
      ? { provider: effectiveName, endpointBound: isEndpointBound(effectiveName) }
      : undefined;
  return {
    kind,
    provider: effectiveName,
    modelId: effectiveModelId,
    baseURL: manualBase,
    apiKey: manualKey,
    ...(binding === undefined ? {} : { binding }),
  };
}
