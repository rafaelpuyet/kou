// OpenCode stores its credentials in a per-provider file, in two forms: an API key
// (`type: "key"`) or a session with refresh (`type: "oauth"`). The key can be imported; the
// session is re-read from the source every time and not refreshed here: refreshing can leave the person
// without OpenCode.
//
// The file stores its own account under `opencode-go` (current CLI) or the older `opencode`.
// Only the OpenCode account is offered. The file also stores BYOK keys of other providers
// (an NVIDIA key put by hand inside OpenCode, for example), and those are not "OpenCode":
// importing them under this name would lie about where the credential comes from and who pays.
//
// The same account serves two providers: the Go subscription and Zen, which charges per request.
// The person links the account once, through Go's connector; Zen's only resolves the credential.

import { join } from "node:path";
import { providerFor } from "./catalog.js";
import { firstExisting, readJson, text } from "./read.js";
import type { Connector, ConnectorCredential, ConnectorReport, ConnectorSource } from "./types.js";

/** Account ids OpenCode uses inside `auth.json`, newest first. */
const ACCOUNT_IDS = ["opencode-go", "opencode"] as const;

const RELATIVE_PATHS = [
  ".local/share/opencode/auth.json",
  ".config/opencode/auth.json",
  "AppData/Local/opencode/auth.json",
  ".opencode/auth.json",
] as const;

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

/** The connector of a catalog provider that the OpenCode account pays for; both share their id. */
function accountConnector(id: string, label: string): Connector {
  return {
    id,
    label,
    reads: (home) => RELATIVE_PATHS.map((relative) => join(home, relative)),
    async detect(home): Promise<ConnectorReport> {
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
      if (!isAccountId(accountId)) throw new Error("unknown provider");
      const provider = providerFor(id);
      if (provider === undefined) throw new Error("unknown provider");
      const path = firstExisting(home, RELATIVE_PATHS);
      const auth = path === null ? undefined : readJson(path);
      const entry = auth?.[accountId];
      if (!isEntry(entry)) throw new Error("source not found");
      const apiKey = text(entry.type) === "oauth" ? text(entry.access) : text(entry.key);
      if (apiKey === "") throw new Error("empty credential");
      return {
        provider: id,
        baseURL: provider.baseURL,
        api: provider.api,
        apiKeyEnv: provider.apiKeyEnv,
        apiKey,
        models: provider.models ?? [],
      };
    },
  };
}

export const opencodeConnector = accountConnector("opencode", "OpenCode");
export const opencodeZenConnector = accountConnector("opencode-zen", "OpenCode Zen");
