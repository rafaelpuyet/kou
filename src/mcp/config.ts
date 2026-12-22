// MCP server config parsing: stdio (command+args) and HTTP (url+headers).
// Sources (last wins): MCP_SERVERS env, kou.config.json mcp/mcpServers, and
// <dataDir>/mcp.json (which also registers local scripts from <dataDir>/tools/).
// A bare string value is treated as an HTTP URL.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { processEnv } from "../env.js";
export interface McpServerConfig {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

function isStrMap(v: unknown): v is Record<string, string> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  return Object.values(v as Record<string, unknown>).every((x) => typeof x === "string");
}

function normalize(name: string, value: unknown): McpServerConfig | null {
  if (typeof value === "string") {
    const url = value.trim();
    return url === "" ? null : { name, transport: "http", url };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (typeof o["command"] === "string" && o["command"].trim() !== "") {
    return {
      name,
      transport: "stdio",
      command: o["command"].trim(),
      ...(Array.isArray(o["args"]) ? { args: o["args"].map(String) } : {}),
      ...(isStrMap(o["env"]) ? { env: o["env"] } : {}),
      ...(typeof o["cwd"] === "string" ? { cwd: o["cwd"] } : {}),
    };
  }
  const url = typeof o["url"] === "string" ? o["url"].trim() : "";
  if (url !== "") {
    return { name, transport: "http", url, ...(isStrMap(o["headers"]) ? { headers: o["headers"] } : {}) };
  }
  return null;
}

function parseSource(v: unknown, out: McpServerConfig[]): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return;
  const r = v as Record<string, unknown>;
  const inner = r["servers"] ?? r["mcpServers"];
  const src =
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : r;
  for (const [k, vv] of Object.entries(src)) {
    const cfg = normalize(k, vv);
    if (cfg !== null) out.push(cfg);
  }
}

/** Parses one MCP source map (flat `{ name: value }` or `{ servers: { … } }`). */
export function mcpSourceConfigs(v: unknown): McpServerConfig[] {
  const out: McpServerConfig[] = [];
  parseSource(v, out);
  return out;
}

export function mcpServerConfigs(rawConfig: unknown, env: NodeJS.ProcessEnv = processEnv()): McpServerConfig[] {
  const out: McpServerConfig[] = [];
  const envRaw = (env["MCP_SERVERS"] ?? "").trim();
  if (envRaw !== "") {
    try {
      parseSource(JSON.parse(envRaw) as unknown, out);
    } catch {
      // ignore malformed MCP_SERVERS
    }
  }
  if (typeof rawConfig === "object" && rawConfig !== null) {
    const r = rawConfig as Record<string, unknown>;
    for (const s of [r["mcp"], r["mcpServers"]]) {
      parseSource(s, out);
    }
  }
  const byName = new Map<string, McpServerConfig>();
  for (const c of out) byName.set(c.name, c);
  return [...byName.values()];
}

/** Servers declared in <dataDir>/mcp.json, the manifest the agent edits with write/edit. */
export function mcpFileConfigs(dataDir: string): McpServerConfig[] {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, "mcp.json"), "utf8");
  } catch {
    return [];
  }
  try {
    return mcpSourceConfigs(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

/** The directory that holds server code, when it exists (the container mounts it next to the app). */
export function mcpServersRoot(): string | undefined {
  const root = resolve(process.cwd(), "mcp-servers");
  return existsSync(root) ? root : undefined;
}

/** Later lists win by name: the editable manifest overrides the read-only config. */
export function mergeMcpConfigs(...lists: readonly McpServerConfig[][]): McpServerConfig[] {
  const byName = new Map<string, McpServerConfig>();
  for (const list of lists) for (const config of list) byName.set(config.name, config);
  return [...byName.values()];
}
