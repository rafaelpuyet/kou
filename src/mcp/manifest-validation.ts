export class McpManifestError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = "McpManifestError";
  }
}

export interface McpAccessView {
  readOnly: boolean;
  ask: boolean;
  tools: Record<string, "ask" | "deny">;
}

export interface McpServerView {
  name: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  hasEnv: boolean;
  hasHeaders: boolean;
  kouAccess: McpAccessView;
  source: "manifest" | "config" | "env";
  active: boolean;
  tools: string[];
}

export interface AccessPatch {
  readOnly?: boolean;
  ask?: boolean;
  tools?: Record<string, "ask" | "deny">;
}

export interface ManifestContext {
  root: Record<string, unknown>;
  map: Record<string, unknown>;
  key: "servers" | "mcpServers" | null;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_RE = /^\S(?:.{0,254}\S)?$/u;
const BAD_CHARS = /[\p{Cc}\p{Bidi_Control}\u200b-\u200d\u2028\u2029]/u;
const RESERVED_NAMES = new Set(["servers", "mcpservers", "mcp"]);
export const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export const INPUT_KEYS = new Set(["name", "url", "command", "args", "env", "headers"]);
const ACCESS_KEYS = new Set(["readOnly", "ask", "tools"]);
const MAX_URL = 2048;
const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 4096;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isDangerousKey(key: string): boolean {
  if (key === "" || DANGEROUS_KEYS.has(key)) return true;
  const lower = key.toLowerCase();
  if (DANGEROUS_KEYS.has(lower)) return true;
  return Object.hasOwn(Object.prototype, key) || Object.hasOwn(Object.prototype, lower);
}

export function parseMcpName(raw: unknown): string {
  if (typeof raw !== "string" || raw === "") throw new McpManifestError("name is required");
  if (!NAME_RE.test(raw) || isDangerousKey(raw) || RESERVED_NAMES.has(raw.toLowerCase())) {
    throw new McpManifestError("invalid MCP server name");
  }
  return raw;
}

export function validateUrl(raw: unknown): string {
  if (typeof raw !== "string") throw new McpManifestError("url has to be text");
  const url = raw.trim();
  if (
    url === "" ||
    url.length > MAX_URL ||
    BAD_CHARS.test(url) ||
    /\s/.test(url) ||
    /[?#\\]/.test(url)
  ) {
    throw new McpManifestError("invalid MCP server URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new McpManifestError("invalid MCP server URL");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new McpManifestError("invalid MCP server URL");
  }
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new McpManifestError(
      "MCP server URL has to use https (http is only allowed for localhost)",
    );
  }
  if (parsed.hostname === "") throw new McpManifestError("invalid MCP server URL");
  return url;
}

export function validateCommand(raw: unknown): string {
  if (typeof raw !== "string") throw new McpManifestError("command has to be text");
  const command = raw.trim();
  if (command === "" || command.length > MAX_ARG_LENGTH || BAD_CHARS.test(command)) {
    throw new McpManifestError("invalid MCP server command");
  }
  return command;
}

export function validateArgs(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new McpManifestError("args has to be an array of text");
  if (raw.length > MAX_ARGS) throw new McpManifestError("too many MCP server arguments");
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_ARG_LENGTH || BAD_CHARS.test(item)) {
      throw new McpManifestError("invalid MCP server argument");
    }
    out.push(item);
  }
  return out;
}

export function validateStringMap(raw: unknown, field: "env" | "headers"): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new McpManifestError(`${field} has to be an object of text values`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() === "" || key.includes("=") || BAD_CHARS.test(key) || isDangerousKey(key)) {
      throw new McpManifestError(`invalid ${field} entry`);
    }
    if (typeof value !== "string" || BAD_CHARS.test(value)) {
      throw new McpManifestError(`${field} has to be an object of text values`);
    }
    out[key] = value;
  }
  return out;
}

export function parseAccessPatch(raw: unknown): AccessPatch {
  if (!isPlainObject(raw)) throw new McpManifestError("kouAccess has to be an object");
  const unknown = Object.keys(raw).filter((key) => !ACCESS_KEYS.has(key));
  if (unknown.length > 0) {
    throw new McpManifestError(`kouAccess: unknown field ${unknown.join(", ")}`);
  }
  const out: AccessPatch = {};
  if (Object.hasOwn(raw, "readOnly")) {
    if (typeof raw["readOnly"] !== "boolean") {
      throw new McpManifestError("kouAccess.readOnly has to be a boolean");
    }
    out.readOnly = raw["readOnly"];
  }
  if (Object.hasOwn(raw, "ask")) {
    if (typeof raw["ask"] !== "boolean") {
      throw new McpManifestError("kouAccess.ask has to be a boolean");
    }
    out.ask = raw["ask"];
  }
  if (Object.hasOwn(raw, "tools")) {
    const rawTools = raw["tools"];
    if (!isPlainObject(rawTools)) {
      throw new McpManifestError("kouAccess.tools has to be an object");
    }
    const tools: Record<string, "ask" | "deny"> = {};
    for (const [name, rule] of Object.entries(rawTools)) {
      if (
        typeof name !== "string" ||
        !TOOL_RE.test(name) ||
        BAD_CHARS.test(name) ||
        isDangerousKey(name)
      ) {
        throw new McpManifestError("invalid MCP tool name");
      }
      if (rule !== "ask" && rule !== "deny") {
        throw new McpManifestError(`kouAccess rule for tool "${name}" has to be ask or deny`);
      }
      tools[name] = rule;
    }
    out.tools = tools;
  }
  return out;
}
