// Local MCP access rules stored in <dataDir>/mcp.json. Read synchronously on every call so
// edits take effect immediately. Missing file/entry or no kouAccess keeps existing behavior;
// corrupt/unreadable data fails closed.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type McpToolRule = "ask" | "deny";

export interface McpAccess {
  readOnly: boolean;
  ask: boolean;
  tools: Map<string, McpToolRule>;
}

export type McpAccessLookup =
  | { status: "none" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; access: McpAccess };

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return !UNSAFE_KEYS.has(key) && Object.hasOwn(obj, key);
}

function invalid(reason: string): McpAccessLookup {
  return { status: "invalid", reason };
}

export function readMcpAccess(dataDir: string, server: string): McpAccessLookup {
  if (typeof server !== "string" || server.trim() === "" || UNSAFE_KEYS.has(server)) {
    return { status: "none" };
  }

  let raw: string;
  try {
    raw = readFileSync(join(dataDir, "mcp.json"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { status: "none" };
    return invalid("mcp.json could not be read");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid("mcp.json is not valid JSON");
  }
  if (!isRecord(parsed)) return invalid("mcp.json is not a JSON object");

  const servers = hasOwn(parsed, "servers") ? parsed["servers"] : undefined;
  const mcpServers = hasOwn(parsed, "mcpServers") ? parsed["mcpServers"] : undefined;
  const inner = servers ?? mcpServers;
  if (servers !== undefined && mcpServers !== undefined) return invalid("ambiguous MCP configuration");
  if (inner !== undefined && !isRecord(inner)) return invalid("invalid MCP configuration");
  const source = inner ?? parsed;

  if (!hasOwn(source, server)) return { status: "none" };
  const entry = source[server];
  if (typeof entry === "string") return { status: "none" };
  if (!isRecord(entry)) return invalid(`entry for server "${server}" is not an object`);
  if (!hasOwn(entry, "kouAccess")) return { status: "none" };

  const rawAccess = entry["kouAccess"];
  if (!isRecord(rawAccess)) return invalid(`kouAccess for server "${server}" is not an object`);

  if (Object.keys(rawAccess).some((key) => !["ask", "readOnly", "tools"].includes(key))) {
    return invalid("unknown MCP permission");
  }
  let readOnly = false;
  if (hasOwn(rawAccess, "readOnly")) {
    if (typeof rawAccess["readOnly"] !== "boolean") {
      return invalid(`kouAccess.readOnly for server "${server}" is not a boolean`);
    }
    readOnly = rawAccess["readOnly"];
  }

  let ask = false;
  if (hasOwn(rawAccess, "ask")) {
    if (typeof rawAccess["ask"] !== "boolean") {
      return invalid(`kouAccess.ask for server "${server}" is not a boolean`);
    }
    ask = rawAccess["ask"];
  }

  const tools = new Map<string, McpToolRule>();
  if (hasOwn(rawAccess, "tools")) {
    const rawTools = rawAccess["tools"];
    if (!isRecord(rawTools)) return invalid(`kouAccess.tools for server "${server}" is not an object`);
    for (const [key, value] of Object.entries(rawTools)) {
      if (UNSAFE_KEYS.has(key)) return invalid("invalid MCP tool rule");
      if (value !== "ask" && value !== "deny") {
        return invalid(`kouAccess rule for tool "${key}" on server "${server}" is not ask or deny`);
      }
      tools.set(key, value);
    }
  }

  return { status: "ok", access: { readOnly, ask, tools } };
}
