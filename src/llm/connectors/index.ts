// The connector registry: connectors ship compiled with the server.
//
// A connector that fails does not break the others or prevent startup: it is reported and we continue.

import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomicSync } from "../../atomic.js";
import { readJsonObject, readJsonObjectToUpdate } from "../../storage/json-object.js";

import { providerFor } from "./catalog.js";
import { codexConnector } from "./codex.js";
import { opencodeConnector, opencodeZenConnector } from "./opencode.js";
import type { Connector, ConnectorCredential, ConnectorReport } from "./types.js";
import { userHome } from "./types.js";

export const CONNECTORS: readonly Connector[] = [codexConnector, opencodeConnector];

const REMOVED_CONNECTORS = new Set(["claude", "grok", "antigravity"]);

export function connectorById(id: string): Connector | undefined {
  return [...CONNECTORS, opencodeZenConnector].find((connector) => connector.id === id);
}

/** Accounts that pay for a second provider, which is linked and unlinked with the account. */
export const COMPANIONS: Record<string, string> = { [opencodeConnector.id]: opencodeZenConnector.id };

export function companionOf(ref: ProviderSourceRef): (ProviderSourceRef & { provider: string }) | undefined {
  const id = COMPANIONS[ref.connector];
  if (id === undefined) return undefined;
  const account = ref.source.slice(ref.source.indexOf(":") + 1);
  return { provider: id, connector: id, source: `${id}:${account}` };
}

/** What the app renders: each connector with what it found, without secrets. */
export async function detectConnectors(home = userHome()): Promise<ConnectorReport[]> {
  const reports = await Promise.all(
    CONNECTORS.map(async (connector): Promise<ConnectorReport> => {
      if (home === "") {
        return {
          id: connector.id,
          label: connector.label,
          reads: [],
          found: false,
          sources: [],
          detail: "no-home",
        };
      }
      try {
        return await connector.detect(home);
      } catch {
        return {
          id: connector.id,
          label: connector.label,
          reads: connector.reads(home),
          found: false,
          sources: [],
          detail: "failed",
        };
      }
    }),
  );
  return reports;
}

/** Re-reads the credential from the source. Nothing is copied to our own store. */
export async function extractCredential(connectorId: string, sourceId: string, home = userHome()) {
  const connector = connectorById(connectorId);
  if (connector === undefined) throw new Error("unknown connector");
  if (home === "") throw new Error("no home");
  const credential = await connector.extract(home, sourceId);
  // Kept off the serialized shape: the linked client receives the credential, not server routing.
  Object.defineProperty(credential, "source", {
    value: { connector: connectorId, source: sourceId, home },
    enumerable: false,
    configurable: true,
  });
  return credential;
}

/** The provider a connector's source belongs to, even when that source cannot be read right now. */
export function providerOfConnector(connectorId: string): string | undefined {
  const providers: Record<string, string> = {
    codex: "codex",
    opencode: "opencode",
    "opencode-zen": "opencode-zen",
  };
  return providers[connectorId];
}

export type { ConnectorReport, ConnectorSource, ConnectorCredential } from "./types.js";

/** Which connectors exist and which paths they read, without touching disk: that is the consent step. */
export function declareConnectors(
  home = userHome(),
): Array<{ id: string; label: string; reads: string[] }> {
  return CONNECTORS.map((connector) => ({
    id: connector.id,
    label: connector.label,
    reads: home === "" ? [] : connector.reads(home),
  }));
}

export interface ProviderSourceRef {
  connector: string;
  source: string;
}

export interface OriginSource {
  connector: string;
  source: string;
  credential?: ConnectorCredential;
}

const SOURCE_STORE_FILE = "connector-sources.json";

/** Stores the provider entry in the installation, as data: that is what makes the next
 *  startup resolve `PROVIDER=codex` without the product shipping its own providers. The key does not
 *  enter here: the client stores it encrypted and provides it as an environment variable.
 *  A synchronized source is non-secret routing: it lets any paired client's import survive a restart. */
export function persistProviderEntry(
  provider: string,
  cwd = process.cwd(),
  models: string[] = [],
  source?: ProviderSourceRef,
): { wrote: boolean; path: string } {
  const path = resolve(cwd, "providers.json");
  const entry = providerFor(provider);
  if (entry === undefined) return { wrote: false, path };
  const { label: _label, ...fields } = entry;
  // The models the source already knew stay as data: they help pick the model when the
  // catalog does not answer, and they belong to the provider, not invented here.
  const next = {
    ...fields,
    ...(models.length > 0 ? { models } : {}),
    ...(source === undefined
      ? {}
      : { source: { connector: source.connector, source: source.source } }),
  };
  try {
    const data = { ...readJsonObjectToUpdate(path), [provider]: next };
    writeFileAtomicSync(path, `${JSON.stringify(data, null, 2)}\n`);
    return { wrote: true, path };
  } catch {
    return { wrote: false, path };
  }
}

/** Removes only kou's entry from `providers.json`: the owner's files and other entries stay untouched. */
export function removeProviderEntry(
  provider: string,
  cwd = process.cwd(),
): { removed: boolean; path: string } {
  const path = resolve(cwd, "providers.json");
  const data = readJsonObject(path) ?? {};
  if (!Object.hasOwn(data, provider)) return { removed: false, path };
  delete data[provider];
  try {
    writeFileAtomicSync(path, `${JSON.stringify(data, null, 2)}\n`);
    return { removed: true, path };
  } catch {
    return { removed: false, path };
  }
}

/** Synchronized sources stored with the installation's provider entries, to register at boot. */
export function persistedProviderSources(
  cwd = process.cwd(),
): Array<{ provider: string; connector: string; source: string }> {
  const data = readJsonObject(resolve(cwd, "providers.json")) ?? {};
  const out: Array<{ provider: string; connector: string; source: string }> = [];
  for (const [provider, value] of Object.entries(data)) {
    if (provider === "$comment") continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const source = (value as Record<string, unknown>)["source"];
    if (typeof source !== "object" || source === null || Array.isArray(source)) continue;
    const record = source as Record<string, unknown>;
    const connector = typeof record["connector"] === "string" ? record["connector"].trim() : "";
    const id = typeof record["source"] === "string" ? record["source"].trim() : "";
    if (connector === "" || id === "") continue;
    out.push({ provider, connector, source: id });
  }
  return out;
}

function sourceStorePath(dataDir: string): string {
  return join(dataDir, SOURCE_STORE_FILE);
}

function readSourceStore(dataDir: string): Record<string, ProviderSourceRef> {
  const data = readJsonObject(sourceStorePath(dataDir)) ?? {};
  const out: Record<string, ProviderSourceRef> = {};
  for (const [provider, value] of Object.entries(data)) {
    if (provider === "$comment" || provider.trim() === "") continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const connector = typeof record["connector"] === "string" ? record["connector"].trim() : "";
    const id = typeof record["source"] === "string" ? record["source"].trim() : "";
    if (connector === "" || id === "") continue;
    out[provider] = { connector, source: id };
  }
  return out;
}

/** Stores only the non-secret source reference under the persistent data directory. */
export function persistProviderSource(
  provider: string,
  source: ProviderSourceRef,
  dataDir: string,
): { wrote: boolean; path: string } {
  const path = sourceStorePath(dataDir);
  const name = provider.trim();
  const connector = source.connector.trim();
  const id = source.source.trim();
  if (name === "" || connector === "" || id === "") return { wrote: false, path };
  const current = readSourceStore(dataDir);
  const existing = current[name];
  if (existing !== undefined && existing.connector === connector && existing.source === id) {
    return { wrote: true, path };
  }
  try {
    const next = { ...readJsonObjectToUpdate(path), [name]: { connector, source: id } };
    writeFileAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    return { wrote: true, path };
  } catch {
    return { wrote: false, path };
  }
}

/** Whether the person removed this provider, so its account does not bring it back at startup. */
export function providerDismissed(provider: string, dataDir: string): boolean {
  const entry = readJsonObject(sourceStorePath(dataDir))?.[provider];
  return (entry as { dismissed?: unknown } | undefined)?.dismissed === true;
}

/** Remembers that the person removed a provider that its linked account would add again. */
export function dismissProvider(provider: string, dataDir: string): void {
  const path = sourceStorePath(dataDir);
  const next = { ...readJsonObjectToUpdate(path), [provider]: { dismissed: true } };
  writeFileAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

/** Forgets the source reference of a removed provider in the persistent data directory. */
export function removeProviderSource(
  provider: string,
  dataDir: string,
): { removed: boolean; path: string } {
  const path = sourceStorePath(dataDir);
  const name = provider.trim();
  const current = readJsonObject(path) ?? {};
  if (name === "" || !Object.hasOwn(current, name)) return { removed: false, path };
  const next = { ...current };
  delete next[name];
  try {
    writeFileAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    return { removed: true, path };
  } catch {
    return { removed: false, path };
  }
}

/** Sources kept under the data directory, readable without depending on the working directory. */
export function persistedDataDirSources(
  dataDir: string,
): Array<{ provider: string; connector: string; source: string }> {
  return Object.entries(readSourceStore(dataDir)).map(([provider, ref]) => ({
    provider,
    connector: ref.connector,
    source: ref.source,
  }));
}

function connectorOfRef(source: string): string {
  return (source.split(":")[0] ?? "").trim();
}

function removeRetiredEntries(
  data: Record<string, unknown>,
  connectorOf: (value: unknown) => string,
): { next: Record<string, unknown>; changed: boolean } {
  const next: Record<string, unknown> = {};
  let changed = false;
  for (const [key, value] of Object.entries(data)) {
    if (REMOVED_CONNECTORS.has(connectorOf(value))) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return { next, changed };
}

function sourceConnectorOf(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  const nested = record["source"];
  const holder =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : record;
  const connector = holder["connector"];
  return typeof connector === "string" ? connector.trim() : "";
}

function storeConnectorOf(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "";
  const connector = (value as Record<string, unknown>)["connector"];
  return typeof connector === "string" ? connector.trim() : "";
}

/** Prunes persisted entries left by connectors no longer shipped: providers.json entries and
 *  DATA_DIR/connector-sources.json references. Each rewritten file keeps a `.bak` copy; on a
 *  write failure the previous contents are restored and a second run is a no-op. */
export function pruneRemovedConnectorEntries(cwd: string, dataDir: string): string[] {
  const files = [
    { path: resolve(cwd, "providers.json"), connectorOf: sourceConnectorOf, mode: undefined },
    { path: sourceStorePath(dataDir), connectorOf: storeConnectorOf, mode: 0o600 },
  ];
  const pending: Array<{ path: string; data: string; mode?: number }> = [];
  for (const file of files) {
    const raw = readJsonObject(file.path);
    if (raw === undefined) continue;
    const { next, changed } = removeRetiredEntries(raw, file.connectorOf);
    if (!changed) continue;
    pending.push({ path: file.path, data: `${JSON.stringify(next, null, 2)}\n`, mode: file.mode });
  }
  if (pending.length === 0) return [];
  const backedUp: string[] = [];
  try {
    for (const item of pending) {
      copyFileSync(item.path, `${item.path}.bak`);
      backedUp.push(item.path);
    }
    for (const item of pending) {
      writeFileAtomicSync(item.path, item.data, item.mode);
    }
    return pending.map((item) => item.path);
  } catch {
    for (const path of backedUp) {
      try {
        copyFileSync(`${path}.bak`, path);
      } catch {
        // The original is left as it is when the backup cannot be restored.
      }
    }
    return [];
  }
}

/** All source references declared to the installation: environment, legacy providers.json and data dir. */
export function connectorSourceRefs(
  dataDir: string,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const known = (source: string) => connectorById(connectorOfRef(source)) !== undefined;
  const declared = (env.KOU_CONNECTOR_SOURCES ?? env.KOU_CONNECTOR_SOURCE ?? "")
    .split(",")
    .map((source) => source.trim())
    .filter((source) => source !== "" && known(source));
  const stored = [...persistedProviderSources(cwd), ...persistedDataDirSources(dataDir)]
    .map((entry) =>
      entry.source.startsWith(`${entry.connector}:`)
        ? entry.source
        : `${entry.connector}:${entry.source}`,
    )
    .filter(known);
  // Persisted sources go last: a re-sync from any paired client wins over a stale environment ref.
  return [...new Set([...declared, ...stored])];
}

/** The sources the installation declared. A failing source is still returned so every use retries
 *  it and reports its reason instead of falling back to an older key. */
export async function readOriginSources(opts: {
  dataDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  extract?: (connector: string, source: string) => Promise<ConnectorCredential>;
  onError?: (source: string, reason: string) => void;
}): Promise<OriginSource[]> {
  const extract = opts.extract ?? extractCredential;
  const refs = connectorSourceRefs(opts.dataDir, opts.cwd ?? process.cwd(), opts.env ?? process.env);
  const out: OriginSource[] = [];
  for (const source of refs) {
    const connector = source.split(":")[0] ?? "";
    if (connector === "") continue;
    try {
      out.push({ connector, source, credential: await extract(connector, source) });
    } catch (err) {
      out.push({ connector, source });
      opts.onError?.(source, err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}
