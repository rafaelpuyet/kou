// openai | openai-compatible, from BASE_URL/name or the catalog. No hardcoded secrets: apiKey
// only comes from env or config, and providers.json stores env names, never values.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { LanguageModel } from "ai";
import { processEnv } from "../env.js";
import {
  hasCredential,
  hasCredentialSource,
  KEYED_API_KEY,
  resolveCredential,
  type ResolvedCredential,
} from "./credentials.js";
import { keyedProviders } from "./keyed-providers.js";
import type { ProviderKind } from "./provider-kind.js";
import { decisionRows, opencodeService, servedModels, ZEN_USER_AGENT } from "./opencode-zen.js";

/** A header can take its value from the environment (`$NAME`): a session's account identifier
 *  changes per person and cannot live fixed in the catalog. */
export function withEnvHeaders(
  headers: Record<string, string> | undefined,
  env: Record<string, string | undefined>,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!value.startsWith("$")) {
      out[name] = value;
      continue;
    }
    const fromEnv = env[value.slice(1)] ?? "";
    // A header without a value is not sent: sending it empty breaks the session for a worse reason.
    if (fromEnv !== "") out[name] = fromEnv;
  }
  return out;
}

/** Asking a provider for its model list is a menu, not work: short patience, no retry. */
export const MODELS_TIMEOUT_MS = 4_000;

export interface CatalogEntry {
  api: string;
  baseURL: string;
  apiKeyEnv: string;
  headers?: Record<string, string>;
  models?: string[];
  /** Declared decision models for endpoints that do not publish them on `/models`. */
  decisionModels?: string[];
  /** Extra parameters to request the catalog, when the provider requires them. */
  modelsQuery?: string;
}

export type ProviderCatalog = Record<string, CatalogEntry>;

const BUILTIN_CATALOG: ProviderCatalog = {
  openai: {
    api: "openai-completions",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  "openai-compatible": {
    api: "openai-completions",
    baseURL: "",
    apiKeyEnv: "API_KEY",
  },
};

/** Hand-entered providers in use. An account linked under the same name keeps it: its credential must
 *  never travel to an address typed by hand. */
function activeKeyedProviders() {
  return keyedProviders().filter(({ provider }) => !hasCredentialSource(provider));
}

export function isKeyedProvider(name: string): boolean {
  return activeKeyedProviders().some(({ provider }) => provider === name);
}

/** The providers this installation has as data: those imported or configured, and the hand-entered ones.
 *  It differs from the full catalog, which also brings built-in ones to resolve, not to choose. */
export function installedProviders(cwd = process.cwd()): string[] {
  return [...new Set([...writtenProviders(cwd), ...activeKeyedProviders().map(({ provider }) => provider)])];
}

function writtenProviders(cwd: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(resolve(cwd, "providers.json"), "utf-8")) as unknown;
    if (typeof raw !== "object" || raw === null) return [];
    return Object.keys(raw as Record<string, unknown>).filter((n) => n.trim() !== "" && n !== "$comment");
  } catch {
    return [];
  }
}

/** What the product knows about a provider, without the label the app shows. */
export function builtinProviderEntry(id: string): CatalogEntry | undefined {
  return BUILTIN_CATALOG[id];
}

export interface ProviderOptions {
  name?: string;
  baseURL?: string;
  apiKey?: string;
  model: string;
}

export interface ProviderResult {
  kind: ProviderKind;
  model: LanguageModel;
  provider: string;
  modelId: string;
  baseURL: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

export interface ProviderContext {
  env?: NodeJS.ProcessEnv;
  catalog?: ProviderCatalog;
  catalogCwd?: string;
  /** Explicit credential probes bypass the live credential registry. */
  useRegistry?: boolean;
  /** The explicit credential is synchronized or live-resolved: never follow redirects. */
  redirectError?: boolean;
}

export interface ProviderBinding {
  provider: string;
  endpointBound: boolean;
  headersTemplate?: Record<string, string>;
}

export function normalizeBaseURL(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function urlWithinBase(url: string, baseURL: string): boolean {
  if (!URL.canParse(url) || !URL.canParse(baseURL)) return false;
  const target = new URL(url);
  const base = new URL(baseURL);
  const path = base.pathname.replace(/\/+$/, "");
  return target.origin === base.origin && (target.pathname === path || target.pathname.startsWith(`${path}/`));
}

/** Checked with the credential read for this request: the provider may have changed since it was prepared. */
export function maySign(credential: ResolvedCredential, url: string, preparedBound = false): boolean {
  return !(preparedBound || credential.endpointBound) || urlWithinBase(url, credential.baseURL ?? "");
}

export async function credentialsFor(
  name: string,
  ctx: ProviderContext,
): Promise<{ env: Record<string, string | undefined>; resolved?: ResolvedCredential }> {
  const baseEnv = ctx.env ?? processEnv();
  if (ctx.useRegistry !== false && hasCredential(name)) {
    const resolved = await resolveCredential(name);
    if (resolved === undefined || resolved.apiKey.trim() === "") {
      throw new Error(
        hasCredentialSource(name)
          ? `credential source for '${name}' is no longer available`
          : `credential for '${name}' is no longer available`,
      );
    }
    return { env: { ...baseEnv, ...resolved.env }, resolved };
  }
  return { env: baseEnv };
}

export function splitModelId(model: string): { prefix?: string; id: string } {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash < 0) return { id: trimmed };
  const head = trimmed.slice(0, slash).trim();
  const tail = trimmed.slice(slash + 1).trim();
  if (head === "") return { id: tail };
  return { prefix: head, id: tail };
}

export function loadProvidersCatalog(cwd = process.cwd()): ProviderCatalog {
  const out = writtenCatalog(cwd);
  for (const { provider, baseURL, apiKey, api = "openai-completions" } of activeKeyedProviders()) {
    out[provider] = { api, baseURL, apiKeyEnv: apiKey === "" ? "" : KEYED_API_KEY };
  }
  return out;
}

function writtenCatalog(cwd: string): ProviderCatalog {
  const out: ProviderCatalog = { ...BUILTIN_CATALOG };
  const path = resolve(cwd, "providers.json");
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const api = typeof rec["api"] === "string" ? rec["api"] : "openai-completions";
      const baseURL = typeof rec["baseURL"] === "string" ? rec["baseURL"] : "";
      const apiKeyEnv = typeof rec["apiKeyEnv"] === "string" ? rec["apiKeyEnv"] : "";
      const headers =
        typeof rec["headers"] === "object" &&
        rec["headers"] !== null &&
        !Array.isArray(rec["headers"])
          ? (rec["headers"] as Record<string, string>)
          : undefined;
      const models = Array.isArray(rec["models"])
        ? (rec["models"] as unknown[]).filter((m): m is string => typeof m === "string")
        : undefined;
      const decisionModels = Array.isArray(rec["decisionModels"])
        ? (rec["decisionModels"] as unknown[]).filter(
            (m): m is string => typeof m === "string" && m.trim() !== "",
          )
        : undefined;
      const modelsQuery = typeof rec["modelsQuery"] === "string" ? rec["modelsQuery"] : undefined;
      out[k] = {
        api,
        baseURL,
        apiKeyEnv,
        headers,
        ...(models !== undefined && models.length > 0 ? { models } : {}),
        ...(decisionModels !== undefined && decisionModels.length > 0 ? { decisionModels } : {}),
        ...(modelsQuery === undefined ? {} : { modelsQuery }),
      };
    }
  } catch {
    // tolerant parser: ignore corrupted json
  }
  return out;
}

/** Rows published on `/models`, shared by the chat and decision model lists. */
export async function publishedModelRows(
  name: string,
  ctx: ProviderContext,
): Promise<{ rows: unknown[]; base: string } | undefined> {
  const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
  const entry = catalog[name];
  if (entry === undefined) return undefined;
  const base = entry.baseURL.trim().replace(/\/+$/, "");
  if (base === "") return undefined;
  let credentials: { env: Record<string, string | undefined>; resolved?: ResolvedCredential };
  try {
    credentials = await credentialsFor(name, ctx);
  } catch {
    return undefined;
  }
  const env = credentials.env;
  const resolved = credentials.resolved;
  if (resolved !== undefined && !maySign(resolved, `${base}/models`, entry.apiKeyEnv === KEYED_API_KEY)) {
    return undefined;
  }
  const noRedirect = resolved !== undefined || ctx.redirectError === true;
  const key = resolved !== undefined ? resolved.apiKey : entry.apiKeyEnv ? (env[entry.apiKeyEnv] ?? "") : "";
  // A provider may require parameters to publish its catalog (the client version, for
  // example): they come from the environment, like headers.
  const query = (entry.modelsQuery ?? "").replace(
    /\$([A-Z0-9_]+)/g,
    (_all, name: string) => env[name] ?? "",
  );
  const suffix = query.trim() === "" ? "" : `?${query}`;
  try {
    const res = await fetch(`${base}/models${suffix}`, {
      headers: {
        ...(opencodeService(base) === "zen" ? { "user-agent": ZEN_USER_AGENT } : {}),
        ...(key !== "" ? { authorization: `Bearer ${key}` } : {}),
        ...(withEnvHeaders(entry.headers, env) ?? {}),
      },
      ...(noRedirect ? { redirect: "error" as const } : {}),
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: unknown; models?: unknown };
    // OpenAI publishes `data`; the Codex catalog publishes `models` with `slug`.
    const rows = Array.isArray(body.data)
      ? body.data
      : Array.isArray(body.models)
        ? body.models
        : undefined;
    return rows === undefined ? undefined : { rows, base };
  } catch {
    return undefined;
  }
}

function modelIds(rows: unknown[]): string[] {
  return rows
    .map((m) => {
      if (typeof m !== "object" || m === null) return undefined;
      const row = m as Record<string, unknown>;
      return row["id"] ?? row["slug"];
    })
    .filter((id): id is string => typeof id === "string" && id.trim() !== "");
}

/** Models a provider publishes: the catalog's own list when it has one, otherwise whatever
 * the endpoint reports on `/models`. Empty when it cannot be asked — the caller falls back to
 * telling the person the id to type. */
export async function fetchCatalogModels(
  name: string,
  ctx: ProviderContext = {},
): Promise<string[]> {
  const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
  const entry = catalog[name];
  if (entry === undefined) return [];
  if (entry.models !== undefined && entry.models.length > 0) return entry.models;
  const published = await publishedModelRows(name, ctx);
  if (published === undefined) return [];
  return modelIds(servedModels(published.base, published.rows));
}

/** Decision models a provider publishes on `/models` (`type: "decision"`) or declares in its
 *  catalog entry. Empty when there are none or they cannot be asked. */
export async function fetchDecisionModels(
  name: string,
  ctx: ProviderContext = {},
): Promise<string[]> {
  const catalog = ctx.catalog ?? loadProvidersCatalog(ctx.catalogCwd);
  const entry = catalog[name];
  if (entry === undefined) return [];
  if (entry.decisionModels !== undefined && entry.decisionModels.length > 0) return entry.decisionModels;
  const published = await publishedModelRows(name, ctx);
  if (published === undefined) return [];
  return modelIds(decisionRows(published.rows));
}
