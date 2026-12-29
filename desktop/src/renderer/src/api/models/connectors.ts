import { asObject, list, num, str } from "./parse";

export type ConnectorSourceStatus =
  | "ready"
  | "unreadable"
  | "unrouted"
  | "unsupported"
  | "unknown";

export interface ConnectorSource {
  id: string;
  label: string;
  kind: string;
  status: ConnectorSourceStatus;
  provider: string | null;
  expiresAt: string | null;
  detail: string | null;
}

export interface ConnectorReport {
  id: string;
  label: string;
  reads: string[];
  found: boolean;
  sources: ConnectorSource[];
  detail: string | null;
}

export interface ConnectorCredential {
  provider: string;
  baseUrl: string;
  api: string;
  apiKey: string;
  models: string[];
  env: Record<string, string>;
}

export interface ConnectorTest {
  ok: boolean;
  model: string;
  ms: number;
  error: string | null;
}

export interface ConnectorImport {
  credential: ConnectorCredential;
  test: ConnectorTest | null;
}

export function parseConnectorReport(raw: unknown): ConnectorReport {
  const json = asObject(raw);
  return {
    id: str(json.id),
    label: str(json.label),
    reads: list(json.reads).filter((item): item is string => typeof item === "string"),
    found: json.found === true,
    sources: list(json.sources)
      .map((item) => asObject(item))
      .map((item) => {
        const statusRaw = str(item.status);
        const status: ConnectorSourceStatus =
          statusRaw === "ready"
            ? "ready"
            : statusRaw === "unreadable" ||
                statusRaw === "unrouted" ||
                statusRaw === "unsupported"
              ? statusRaw
              : "unknown";
        return {
          id: str(item.id),
          label: str(item.label),
          kind: str(item.kind, "key"),
          status,
          provider: typeof item.provider === "string" ? item.provider : null,
          expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
          detail: typeof item.detail === "string" ? item.detail : null,
        };
      }),
    detail: typeof json.detail === "string" ? json.detail : null,
  };
}

export function parseConnectorImport(raw: unknown): ConnectorImport {
  const json = asObject(raw);
  const testRaw = asObject(json.test);
  return {
    credential: {
      provider: str(json.provider),
      baseUrl: str(json.baseURL),
      api: str(json.api),
      // Legacy servers may echo secrets back; credentials never leave the server.
      apiKey: "",
      models: list(json.models).filter((item): item is string => typeof item === "string"),
      env: {},
    },
    test:
      json.test && typeof json.test === "object"
        ? {
            ok: testRaw.ok === true,
            model: str(testRaw.model),
            ms: num(testRaw.ms),
            error: typeof testRaw.error === "string" ? testRaw.error : null,
          }
        : null,
  };
}

/** An official app installed where the server runs, which lends the person's plan. */
export interface OfficialClient {
  id: "claude" | "chatgpt" | "antigravity" | "grok";
  installed: boolean;
  signedIn: boolean;
  enabled: boolean;
}

export function parseOfficialClient(raw: unknown): OfficialClient | null {
  const json = asObject(raw);
  if (json.id !== "claude" && json.id !== "chatgpt" && json.id !== "antigravity" && json.id !== "grok") return null;
  return {
    id: json.id,
    installed: json.installed === true,
    signedIn: json.signedIn === true,
    enabled: json.enabled === true,
  };
}

/** One of the periods a plan is limited by. */
export interface PlanWindow {
  minutes: number | null;
  name: string | null;
  usedPercent: number;
  resetsAt: number | null;
}

export interface PlanLimits {
  id: OfficialClient["id"];
  plan: string | null;
  /** `null` when the official app could not say. */
  windows: PlanWindow[] | null;
}

export function parsePlanLimits(raw: unknown): PlanLimits | null {
  const json = asObject(raw);
  const client = parseOfficialClient(raw);
  return client && {
    id: client.id,
    plan: str(json.plan) || null,
    windows: Array.isArray(json.windows) ? json.windows.map(asObject).map((window) => {
      const resetsAt = Date.parse(str(window.resetsAt));
      return {
        minutes: typeof window.minutes === "number" ? window.minutes : null,
        name: str(window.name) || null,
        usedPercent: num(window.usedPercent),
        resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
      };
    }) : null,
  };
}
