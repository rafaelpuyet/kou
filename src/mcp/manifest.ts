// MCP manifest editing from the paired phone: validate names, addresses, commands and access
// rules, then rewrite <dataDir>/mcp.json atomically without ever exposing stored secrets.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { readMcpAccess } from "./access.js";
import { mcpFileConfigs, mcpServerConfigs, mergeMcpConfigs, type McpServerConfig } from "./config.js";
import {
  DANGEROUS_KEYS,
  INPUT_KEYS,
  McpManifestError,
  isPlainObject,
  parseAccessPatch,
  parseMcpName,
  validateArgs,
  validateCommand,
  validateStringMap,
  validateUrl,
  type ManifestContext,
  type McpAccessView,
  type McpServerView,
} from "./manifest-validation.js";

export { McpManifestError, parseMcpName } from "./manifest-validation.js";
export type { McpAccessView, McpServerView } from "./manifest-validation.js";

function manifestPath(dataDir: string): string {
  return join(resolve(dataDir), "mcp.json");
}

function readManifest(dataDir: string): ManifestContext {
  const path = manifestPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const root: Record<string, unknown> = { mcpServers: {} };
      return { root, map: root["mcpServers"] as Record<string, unknown>, key: "mcpServers" };
    }
    throw new McpManifestError("mcp.json could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new McpManifestError("mcp.json is not valid JSON");
  }
  if (!isPlainObject(parsed)) throw new McpManifestError("mcp.json has to be a JSON object");
  if (Object.keys(parsed).some((key) => DANGEROUS_KEYS.has(key))) {
    throw new McpManifestError("invalid mcp.json");
  }
  const hasServers = Object.hasOwn(parsed, "servers");
  const hasMcpServers = Object.hasOwn(parsed, "mcpServers");
  if (hasServers && hasMcpServers) throw new McpManifestError("ambiguous mcp.json");
  if (hasServers || hasMcpServers) {
    const key = hasServers ? "servers" : "mcpServers";
    const inner = parsed[key];
    if (!isPlainObject(inner)) throw new McpManifestError("invalid mcp.json");
    return { root: parsed, map: inner, key };
  }
  return { root: parsed, map: parsed, key: null };
}

function writeManifest(dataDir: string, root: Record<string, unknown>): void {
  const dir = resolve(dataDir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "mcp.json");
  const tmp = join(dir, `.mcp.json.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // never created or already renamed
    }
    throw err;
  }
}

function entryObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value === "string") {
    const url = value.trim();
    if (url === "") throw new McpManifestError(`invalid MCP server entry "${name}"`);
    return { url: value };
  }
  if (!isPlainObject(value)) throw new McpManifestError(`invalid MCP server entry "${name}"`);
  return value;
}

export function upsertMcpServer(dataDir: string, raw: unknown): void {
  if (!isPlainObject(raw)) throw new McpManifestError("MCP server has to be an object");
  const unknown = Object.keys(raw).filter((key) => !INPUT_KEYS.has(key));
  if (unknown.length > 0) throw new McpManifestError(`unknown field ${unknown.join(", ")}`);
  const name = parseMcpName(raw["name"]);
  const hasUrl = raw["url"] !== undefined;
  const hasCommand = raw["command"] !== undefined;
  if (hasUrl && hasCommand) throw new McpManifestError("provide either url or command, not both");
  if (!hasUrl && !hasCommand) throw new McpManifestError("url or command is required");
  if (hasUrl && raw["args"] !== undefined) {
    throw new McpManifestError("args is only valid for stdio servers");
  }
  const url = hasUrl ? validateUrl(raw["url"]) : undefined;
  const command = hasCommand ? validateCommand(raw["command"]) : undefined;
  const args = hasCommand && raw["args"] !== undefined ? validateArgs(raw["args"]) : undefined;
  const env = raw["env"] !== undefined ? validateStringMap(raw["env"], "env") : undefined;
  const headers =
    raw["headers"] !== undefined ? validateStringMap(raw["headers"], "headers") : undefined;

  const ctx = readManifest(dataDir);
  const existingKey = Object.keys(ctx.map).find(
    (key) => key !== name && key.toLowerCase() === name.toLowerCase(),
  );
  if (existingKey !== undefined) throw new McpManifestError("duplicate MCP server name");
  const existing = Object.hasOwn(ctx.map, name) ? entryObject(ctx.map[name], name) : undefined;
  const entry: Record<string, unknown> = existing !== undefined ? { ...existing } : {};
  if (url !== undefined) {
    entry["url"] = url;
    delete entry["command"];
    delete entry["args"];
  } else if (command !== undefined) {
    entry["command"] = command;
    delete entry["url"];
    if (args !== undefined && args.length > 0) entry["args"] = args;
    else delete entry["args"];
  }
  if (env !== undefined) {
    if (Object.keys(env).length === 0) delete entry["env"];
    else entry["env"] = env;
  }
  if (headers !== undefined) {
    if (Object.keys(headers).length === 0) delete entry["headers"];
    else entry["headers"] = headers;
  }
  ctx.map[name] = entry;
  writeManifest(dataDir, ctx.root);
}

export function removeMcpServer(dataDir: string, rawName: unknown): string {
  const name = parseMcpName(rawName);
  const ctx = readManifest(dataDir);
  if (!Object.hasOwn(ctx.map, name)) throw new McpManifestError("MCP server not found", 404);
  delete ctx.map[name];
  writeManifest(dataDir, ctx.root);
  return name;
}

function accessFromFile(dataDir: string, name: string): McpAccessView {
  const lookup = readMcpAccess(dataDir, name);
  if (lookup.status !== "ok") return { readOnly: false, ask: false, tools: {} };
  return {
    readOnly: lookup.access.readOnly,
    ask: lookup.access.ask,
    tools: Object.fromEntries(lookup.access.tools),
  };
}

export function setMcpServerAccess(dataDir: string, rawName: unknown, rawAccess: unknown): void {
  const name = parseMcpName(rawName);
  const patch = parseAccessPatch(rawAccess);
  const ctx = readManifest(dataDir);
  if (!Object.hasOwn(ctx.map, name)) throw new McpManifestError("MCP server not found", 404);
  const entry = { ...entryObject(ctx.map[name], name) };
  const current = accessFromFile(dataDir, name);
  entry["kouAccess"] = {
    readOnly: patch.readOnly ?? current.readOnly,
    ask: patch.ask ?? current.ask,
    tools: { ...current.tools, ...(patch.tools ?? {}) },
  };
  ctx.map[name] = entry;
  writeManifest(dataDir, ctx.root);
}

/** Every configured server with secrets stripped: only booleans say whether env/headers exist. */
export function listMcpServers(
  dataDir: string,
  rawConfig: unknown,
  inventory: ReadonlyArray<{ name: string; active: boolean; tools: string[] }> = [],
  env: NodeJS.ProcessEnv = process.env,
): McpServerView[] {
  const configOnly = mcpServerConfigs(rawConfig, {} as NodeJS.ProcessEnv);
  const configNames = new Set(configOnly.map((server) => server.name));
  const envOnly = mcpServerConfigs(undefined, env);
  const envNames = new Set(envOnly.map((server) => server.name));
  const manifestConfigs = mcpFileConfigs(dataDir);
  const manifestNames = new Set(manifestConfigs.map((server) => server.name));
  const merged: McpServerConfig[] = mergeMcpConfigs(
    mcpServerConfigs(rawConfig, env),
    manifestConfigs,
  );
  const live = new Map(inventory.map((item) => [item.name, item]));
  return merged.map((server) => {
    const item = live.get(server.name);
    const source: McpServerView["source"] = manifestNames.has(server.name)
      ? "manifest"
      : configNames.has(server.name)
        ? "config"
        : envNames.has(server.name)
          ? "env"
          : "config";
    return {
      name: server.name,
      transport: server.transport,
      ...(server.transport === "http" && server.url !== undefined ? { url: server.url } : {}),
      ...(server.transport === "stdio" && server.command !== undefined
        ? { command: server.command }
        : {}),
      ...(server.transport === "stdio" && server.args !== undefined ? { args: server.args } : {}),
      hasEnv: server.env !== undefined && Object.keys(server.env).length > 0,
      hasHeaders: server.headers !== undefined && Object.keys(server.headers).length > 0,
      kouAccess: accessFromFile(dataDir, server.name),
      source,
      active: item?.active ?? false,
      tools: item?.tools ?? [],
    };
  });
}
