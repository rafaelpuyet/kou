import { HOSTED_BASE_URLS } from "../shared/providers";
import type { AddProviderInput, HostConfig } from "../shared/types";
import { linkedSourceRefs, persistHostConfig } from "./host-config";
import type { HostRuntime } from "./host-runtime";
import { callAsHost, hostToken, SERVER_UNREACHABLE } from "./local-server";

const COMPATIBLE = "openai-compatible";
const EMPTY_CONFIG: HostConfig = { provider: "", baseUrl: "", model: "", apiKey: "" };

interface KeyedProvider {
  provider: string;
  label?: string;
  baseURL: string;
  apiKey: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The provider a config adds with its own key, as the server takes it. A linked account adds none. */
function keyedProviderOf(config: HostConfig): KeyedProvider | null {
  const provider = text(config.provider);
  if (!provider || linkedSourceRefs(config).length > 0) return null;
  const hosted = HOSTED_BASE_URLS[provider];
  const baseURL = text(config.baseUrl) || hosted;
  // That key belongs to one service: it never goes along with another address.
  const go = HOSTED_BASE_URLS["oc-go"];
  const apiKey = text(config.apiKey) || (baseURL?.replace(/\/+$/, "") === go ? text(config.extra?.OPENCODE_GO_API_KEY) : "");
  if (!baseURL || (hosted && !apiKey)) return null;
  const label = text(config.name).slice(0, 100);
  return { provider, ...(label ? { label } : {}), baseURL, apiKey };
}

export function keyedProviders(config: HostConfig | null, saved: HostConfig[]): KeyedProvider[] {
  return [...(config ? [config] : []), ...saved].flatMap((item) => keyedProviderOf(item) ?? []);
}

function freeId(name: string, taken: Set<string>): string {
  const slug = name
    .normalize("NFD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  // The prefix keeps it apart from every provider the server already knows by name.
  const id = `custom-${slug || "provider"}`;
  let free = id;
  for (let count = 2; taken.has(free); count += 1) free = `${id}-${count}`;
  return free;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** Profiles name a provider by its id, so each key has its own: the one in use keeps it, repeats go away. */
export function separateProviders(config: HostConfig, saved: HostConfig[]): HostConfig[] {
  const known = keyedProviders(config, []);
  return saved.flatMap((item) => {
    const keyed = keyedProviderOf(item);
    if (!keyed) return [item];
    const repeated = known.some(
      (other) =>
        (other.provider === keyed.provider || other.provider.startsWith("custom-")) &&
        other.baseURL === keyed.baseURL &&
        other.apiKey === keyed.apiKey,
    );
    if (repeated) return [];
    const taken = new Set(known.map((other) => other.provider));
    if (!taken.has(keyed.provider)) {
      known.push(keyed);
      return [item];
    }
    const name = keyed.label ?? hostOf(keyed.baseURL);
    const provider = freeId(name, taken);
    known.push({ ...keyed, provider });
    return [{ ...item, provider, name }];
  });
}

function parseInput(raw: unknown): AddProviderInput {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const kind = text(input.kind);
  const apiKey = text(input.apiKey);
  const hosted = kind === COMPATIBLE ? undefined : HOSTED_BASE_URLS[kind];
  if (kind !== COMPATIBLE && !hosted) throw new Error("Local provider unavailable");
  const baseUrl = hosted ?? text(input.baseUrl).replace(/\/+$/, "");
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || (hosted && !apiKey)) {
    throw new Error("Local provider unavailable");
  }
  return { kind, name: text(input.name).slice(0, 100), baseUrl, apiKey };
}

/** Saves the change and applies it to a running server; it never restarts for this. When the server does
 *  not answer, the next health check hands it over. */
async function apply(
  host: HostRuntime,
  next: { config: HostConfig; saved: HostConfig[] },
  request: { method: "PUT" | "DELETE"; body: unknown } | null,
): Promise<void> {
  const { config, savedProviders } = host;
  host.config = next.config;
  host.savedProviders = next.saved;
  persistHostConfig(host, next.config);
  try {
    if (request && host.state === "running") {
      const { status, detail } = await callAsHost(host.dataPath(), { ...request, path: "/providers/keyed" });
      if (status !== 200) throw new Error(detail || "Local provider unavailable");
    }
  } catch (error) {
    if (!(error instanceof Error && error.message === SERVER_UNREACHABLE)) {
      host.config = config;
      host.savedProviders = savedProviders;
      persistHostConfig(host, config ?? EMPTY_CONFIG);
      throw error;
    }
    host.syncedRun = "";
  }
  host.notify();
}

/** A server that restarted by itself is back to the keys it was launched with: it gets the current ones. */
export async function syncKeyedProviders(host: HostRuntime): Promise<void> {
  try {
    const run = await hostToken(host.dataPath());
    if (run === host.syncedRun) return;
    const { config, savedProviders } = host;
    const current = keyedProviders(config, savedProviders);
    const gone = [...host.forgottenKeys].filter((provider) => !current.some((item) => item.provider === provider));
    let taken = true;
    for (const [method, body] of [
      ...current.map((item) => ["PUT", item] as const),
      ...gone.map((provider) => ["DELETE", { provider }] as const),
    ]) {
      const { status } = await callAsHost(host.dataPath(), { method, path: "/providers/keyed", body });
      taken &&= status === 200;
    }
    // A change made meanwhile may have been overwritten with this older list: the next check repeats it.
    if (taken && host.config === config && host.savedProviders === savedProviders) host.syncedRun = run;
  } catch {
    // The next check tries again.
  }
}

/** Returns the id that profiles use for the new provider. */
export async function hostAddProvider(host: HostRuntime, raw: unknown): Promise<string> {
  const { kind, name, baseUrl, apiKey } = parseInput(raw);
  const config = host.config ?? EMPTY_CONFIG;
  const taken = new Set(keyedProviders(config, host.savedProviders).map((item) => item.provider));
  const provider = kind === COMPATIBLE && taken.has(kind) ? freeId(name || hostOf(baseUrl), taken) : kind;
  const entry: HostConfig = { provider, ...(name ? { name } : {}), baseUrl, model: "", apiKey };
  const keyed = keyedProviderOf(entry);
  if (!keyed) throw new Error("Local provider unavailable");
  const replaces = (item: HostConfig) => item.provider === provider && linkedSourceRefs(item).length === 0;
  const active = replaces(config);
  await apply(
    host,
    {
      config: active ? { ...entry, model: config.model, ...(config.fallback ? { fallback: config.fallback } : {}) } : config,
      saved: [...host.savedProviders.filter((item) => !replaces(item)), ...(active ? [] : [entry])],
    },
    { method: "PUT", body: keyed },
  );
  host.forgottenKeys.delete(provider);
  return provider;
}

/** An account and the second provider it brings are read from the same source. */
function withoutProvider(config: HostConfig, provider: string): HostConfig | null {
  const refs = linkedSourceRefs(config);
  if (refs.length === 0) return config.provider === provider ? null : config;
  const gone = provider === "opencode" ? [provider, "opencode-zen"] : [provider];
  const sources = refs.filter((ref) => !gone.includes(ref.split(":")[0] ?? ""));
  const first = sources[0];
  if (first === undefined) return null;
  if (sources.length === refs.length) return config;
  const kept = gone.includes(config.provider) ? EMPTY_CONFIG : config;
  return { ...kept, connector: first.split(":")[0] ?? "", source: first, sources };
}

/** Forgets a provider's key or account here, so the next start does not bring it back. */
export async function hostForgetProvider(host: HostRuntime, raw: unknown): Promise<void> {
  const provider = text(raw);
  if (!provider) throw new Error("Local provider unavailable");
  const items = [host.config ?? EMPTY_CONFIG, ...host.savedProviders];
  const keyed = items.some((item) => item.provider === provider && linkedSourceRefs(item).length === 0);
  if (keyed) host.forgottenKeys.add(provider);
  await apply(
    host,
    {
      config: withoutProvider(host.config ?? EMPTY_CONFIG, provider) ?? EMPTY_CONFIG,
      saved: host.savedProviders.flatMap((item) => withoutProvider(item, provider) ?? []),
    },
    keyed ? { method: "DELETE", body: { provider } } : null,
  );
}
