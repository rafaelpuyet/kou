// The app keeps its linked accounts in `opencode.db`, table `credential`, where `active = 1`
// marks the account in use for each integration; the connector follows that active account.
// Older installations store credentials in `auth.json` under `opencode-go` or the older
// `opencode`, which stays as the fallback. Both forms hold an API key (`type: "key"`) or a
// session with refresh (`type: "oauth"`). The credential is re-read on every use and sessions
// are not refreshed here: refreshing can leave the person without OpenCode.
//
// Only the OpenCode account is offered. The files also store BYOK keys of other providers
// (an NVIDIA key put by hand inside OpenCode, for example), and those are not "OpenCode":
// importing them under this name would lie about where the credential comes from and who pays.
//
// The same account serves two providers: the Go subscription and Zen, which charges per request.
// The person links the account once, through Go's connector; Zen's only resolves the credential.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { providerFor } from "./catalog.js";
import { firstExisting, readJson, text } from "./read.js";
import type { Connector, ConnectorCredential, ConnectorReport, ConnectorSource } from "./types.js";

/** Account ids OpenCode uses inside legacy `auth.json`, newest first. */
const ACCOUNT_IDS = ["opencode-go", "opencode"] as const;
const ACTIVE_ID = "active";

const RELATIVE_PATHS = [
  ".local/share/opencode/auth.json",
  ".config/opencode/auth.json",
  "AppData/Local/opencode/auth.json",
  ".opencode/auth.json",
] as const;
const DB_PATHS = RELATIVE_PATHS.map((path) => path.replace(/auth\.json$/, "opencode.db"));

function isAccountId(value: string): value is (typeof ACCOUNT_IDS)[number] {
  return (ACCOUNT_IDS as readonly string[]).includes(value);
}

function isEntry(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A source keeps the explicit account id so an old link never resolves to another account. */
function sourceOf(provider: string, label: string, accountId: string, entry: Record<string, unknown>): ConnectorSource {
  const kind = text(entry.type) === "oauth" ? "oauth" : "key";
  const secret = kind === "oauth" ? text(entry.access) : text(entry.key);
  const id = `${provider}:${accountId}`;
  if (secret === "") {
    return { id, label, kind, status: "unreadable", detail: "empty-credential" };
  }
  const expiresAt = kind === "oauth" ? isoOf(entry.expires) : undefined;
  return {
    id,
    label,
    kind,
    status: "ready",
    provider,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

function isoOf(value: unknown): string | undefined {
  const ms = typeof value === "number" ? value : Number(text(value));
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

interface StoredCredential {
  kind: "key" | "oauth";
  secret: string;
  expiresAt?: string;
}

function storedCredential(value: unknown): StoredCredential | undefined {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!isEntry(parsed)) return undefined;
  const kind = text(parsed.type) === "oauth" ? "oauth" : "key";
  const secret = kind === "oauth" ? text(parsed.access) : text(parsed.key);
  const expiresAt = kind === "oauth" ? isoOf(parsed.expires) : undefined;
  return { kind, secret, ...(expiresAt === undefined ? {} : { expiresAt }) };
}

/** The account OpenCode has active for the integration serving this provider. */
function activeCredential(connectorId: string, home: string): StoredCredential | undefined {
  const path = firstExisting(home, DB_PATHS);
  if (path === null) return undefined;
  const integrations =
    connectorId === "opencode-zen" ? ["opencode", "opencode-go"] : ["opencode-go", "opencode"];
  const placeholders = integrations.map(() => "?").join(", ");
  const precedence = integrations.map((_, index) => `when ? then ${index}`).join(" ");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const row = db
      .prepare(
        `select value from credential where active = 1 and integration_id in (${placeholders}) ` +
          `order by case integration_id ${precedence} end limit 1`,
      )
      .get(...integrations, ...integrations) as { value?: unknown } | undefined;
    return row === undefined ? undefined : storedCredential(row.value);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function sourcesOf(
  provider: string,
  label: string,
  home: string,
): { path: string | null; sources: ConnectorSource[]; detail?: string } {
  const path = firstExisting(home, RELATIVE_PATHS);
  if (path === null) return { path: null, sources: [] };
  const auth = readJson(path);
  if (auth === undefined) return { path, sources: [], detail: "unreadable-file" };
  for (const accountId of ACCOUNT_IDS) {
    const entry = auth[accountId];
    if (isEntry(entry)) {
      return { path, sources: [sourceOf(provider, label, accountId, entry)] };
    }
  }
  return { path, sources: [], detail: "no-own-account" };
}

function credentialFor(id: string, apiKey: string): ConnectorCredential {
  const provider = providerFor(id);
  if (provider === undefined) throw new Error("unknown provider");
  return {
    provider: id,
    baseURL: provider.baseURL,
    api: provider.api,
    apiKeyEnv: provider.apiKeyEnv,
    apiKey,
    models: provider.models ?? [],
  };
}

/** The connector of a catalog provider that the OpenCode account pays for; both share their id. */
function accountConnector(id: string, label: string): Connector {
  return {
    id,
    label,
    reads: (home) => [...RELATIVE_PATHS, ...DB_PATHS].map((relative) => join(home, relative)),
    async detect(home): Promise<ConnectorReport> {
      const active = activeCredential(id, home);
      if (active !== undefined) {
        const source: ConnectorSource = {
          id: `${id}:${ACTIVE_ID}`,
          label,
          kind: active.kind,
          status: active.secret === "" ? "unreadable" : "ready",
          provider: id,
          ...(active.expiresAt === undefined ? {} : { expiresAt: active.expiresAt }),
          ...(active.secret === "" ? { detail: "empty-credential" } : {}),
        };
        return { id, label, reads: this.reads(home), found: true, sources: [source] };
      }
      const found = sourcesOf(id, label, home);
      return {
        id,
        label,
        reads: this.reads(home),
        found: found.path !== null,
        sources: found.sources,
        ...(found.detail === undefined ? {} : { detail: found.detail }),
      };
    },
    async extract(home, sourceId): Promise<ConnectorCredential> {
      const accountId = sourceId.startsWith(`${id}:`) ? sourceId.slice(id.length + 1) : "";
      if (accountId !== ACTIVE_ID && !isAccountId(accountId)) throw new Error("unknown provider");
      if (providerFor(id) === undefined) throw new Error("unknown provider");
      // Existing links keep their legacy source id and follow the account OpenCode switched to.
      const active = activeCredential(id, home);
      if (active !== undefined) {
        if (active.secret === "") throw new Error("empty credential");
        return credentialFor(id, active.secret);
      }
      if (accountId === ACTIVE_ID) throw new Error("source not found");
      const path = firstExisting(home, RELATIVE_PATHS);
      const auth = path === null ? undefined : readJson(path);
      const entry = auth?.[accountId];
      if (!isEntry(entry)) throw new Error("source not found");
      const apiKey = text(entry.type) === "oauth" ? text(entry.access) : text(entry.key);
      if (apiKey === "") throw new Error("empty credential");
      return credentialFor(id, apiKey);
    },
  };
}

export const opencodeConnector = accountConnector("opencode", "OpenCode");
export const opencodeZenConnector = accountConnector("opencode-zen", "OpenCode Zen");
