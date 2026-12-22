// A connector resolves where the credential of a provider already installed on the machine comes from.
// The provider is data: name, base address, dialect and the variable that stores the key.
// The connector draws no UI and writes no foreign credentials: it detects, reports and delivers.

/** How a source found by the connector is doing. */
export type SourceStatus = "ready" | "unreadable" | "unrouted" | "unsupported";

/** A detected credential. The secret never travels: only what can be shown. */
export interface ConnectorSource {
  /** Identifies the source inside the connector (`opencode:deepseek`). */
  id: string;
  /** The provider as named by the source. */
  label: string;
  /** API key (persistable) or login session (re-read, not stored). */
  kind: "key" | "oauth";
  status: SourceStatus;
  /** Provider identifier in the product catalog, when known. */
  provider?: string;
  expiresAt?: string;
  /** Why it cannot be imported, when it cannot. */
  detail?: string;
}

/** What the app renders: a connector, what it reads and what it found. */
export interface ConnectorReport {
  id: string;
  label: string;
  /** Paths this connector can read, to ask consent before reading. */
  reads: string[];
  /** Whether the source exists on the machine. */
  found: boolean;
  sources: ConnectorSource[];
  detail?: string;
}

/** A provider is data: base address, dialect and the variable that stores the key. */
export interface ProviderEntry {
  label: string;
  baseURL: string;
  api: string;
  apiKeyEnv: string;
  models?: string[];
  headers?: Record<string, string>;
  /** Parameters to request the catalog, when the provider requires them. `$NAME` comes from the environment. */
  modelsQuery?: string;
}

/** Where a credential came from, so it can be read again when it is used. */
export interface CredentialSource {
  connector: string;
  source: string;
  home?: string;
}

/** The resolved credential, ready to configure the provider. */
export interface ConnectorCredential {
  provider: string;
  baseURL: string;
  api: string;
  apiKeyEnv: string;
  apiKey: string;
  models: string[];
  /** Environment variables the provider needs besides the key: an account, a
   *  client version. They are stored with the credential and provided at startup. */
  env?: Record<string, string>;
  /** Source of a synchronized credential. Server-side routing only, never serialized. */
  source?: CredentialSource;
}

export interface Connector {
  id: string;
  label: string;
  reads(home: string): string[];
  detect(home: string): Promise<ConnectorReport>;
  extract(home: string, sourceId: string): Promise<ConnectorCredential>;
}

/** The home of the machine where the server runs. */
export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || "";
}
