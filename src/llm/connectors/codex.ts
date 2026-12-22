// Codex stores two different things in the same file: an API key, if the person loaded it,
// and the plan session (tokens). The key is imported; the session is read and used in memory, without
// refreshing it: refresh belongs to Codex and rotating it from here would leave the person without Codex.

import { join } from "node:path";
import { providerFor } from "./catalog.js";
import { firstExisting, jwtExpiry, readJson, text } from "./read.js";
import type { Connector, ConnectorCredential, ConnectorReport, ConnectorSource } from "./types.js";

const RELATIVE_PATHS = [".codex/auth.json"] as const;

/** The client version: the Codex catalog is only published for the version that requests it. */
function versionOf(home: string): string {
  const path = join(home, ".codex/version.json");
  const file = readJson(path);
  return file === undefined ? "" : text(file.latest_version);
}

function sourcesOf(
  home: string,
  now: number,
): { path: string | null; sources: ConnectorSource[]; detail?: string } {
  const path = firstExisting(home, RELATIVE_PATHS);
  if (path === null) return { path: null, sources: [] };
  const auth = readJson(path);
  if (auth === undefined) return { path, sources: [], detail: "unreadable-file" };

  const openai = providerFor("codex");
  const sources: ConnectorSource[] = [];

  const apiKey = text(auth.OPENAI_API_KEY);
  if (apiKey !== "") {
    sources.push({
      id: "codex:api-key",
      label: "OpenAI",
      kind: "key",
      status: openai === undefined ? "unrouted" : "ready",
      provider: "codex",
    });
  }

  const tokens = auth.tokens;
  const record =
    tokens !== null && typeof tokens === "object" && !Array.isArray(tokens)
      ? (tokens as Record<string, unknown>)
      : undefined;
  const access = text(record?.access_token);
  if (access !== "") {
    const expiresAt = jwtExpiry(access);
    sources.push({
      id: "codex:session",
      label: "OpenAI · ChatGPT",
      kind: "oauth",
      // Existence is the only thing claimed here: whether it works is said by the probe, not a date.
      status: openai === undefined ? "unrouted" : "ready",
      provider: "codex",
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
  }

  if (sources.length === 0) return { path, sources, detail: "no-credential" };
  return { path, sources };
}

export const codexConnector: Connector = {
  id: "codex",
  label: "Codex",
  reads: (home) => RELATIVE_PATHS.map((relative) => join(home, relative)),
  async detect(home): Promise<ConnectorReport> {
    const found = sourcesOf(home, Date.now());
    return {
      id: "codex",
      label: "Codex",
      reads: this.reads(home),
      found: found.path !== null,
      sources: found.sources,
      ...(found.detail === undefined ? {} : { detail: found.detail }),
    };
  },
  async extract(home, sourceId): Promise<ConnectorCredential> {
    const provider = providerFor("codex");
    if (provider === undefined) throw new Error("unknown provider");
    const path = firstExisting(home, RELATIVE_PATHS);
    const auth = path === null ? undefined : readJson(path);
    if (auth === undefined) throw new Error("source not found");
    const tokens = auth.tokens;
    const record =
      tokens !== null && typeof tokens === "object" && !Array.isArray(tokens)
        ? (tokens as Record<string, unknown>)
        : {};
    // The subscription needs two pieces: access and the account it belongs to. Both
    // travel with the credential, never to the model.
    const access =
      sourceId === "codex:session"
        ? text(record.access_token)
        : sourceId === "codex:api-key"
          ? text(auth.OPENAI_API_KEY)
          : "";
    if (access === "") throw new Error("empty credential");
    return {
      provider: "codex",
      baseURL: provider.baseURL,
      api: provider.api,
      apiKeyEnv: provider.apiKeyEnv,
      apiKey: access,
      models: provider.models ?? [],
      env: {
        OPENAI_ACCESS_TOKEN: access,
        ...(text(record.account_id) === "" ? {} : { CHATGPT_ACCOUNT_ID: text(record.account_id) }),
        ...(versionOf(home) === "" ? {} : { CODEX_CLIENT_VERSION: versionOf(home) }),
      },
    };
  },
};
