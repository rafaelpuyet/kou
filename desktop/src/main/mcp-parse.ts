import { lstatSync } from "node:fs";
import type { McpAccess, McpAddInput } from "../shared/types";
export type McpErrorCode = "invalid" | "duplicate" | "manifest" | "unavailable";
const CODES = new Set(["invalid", "duplicate", "manifest", "unavailable"]);
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED = new Set(["servers", "mcpservers", "mcp"]);
const BAD = /[\p{Cc}\p{Bidi_Control}\u200b-\u200d\u2028\u2029]/u;
export const own = (o: object, k: string) => Object.hasOwn(o, k);
export const priv = (k: string) => k.startsWith("_") || k.startsWith("$");
export function fail(code: McpErrorCode): never {
  throw new Error(code);
}
export function clean(e: unknown, f: McpErrorCode): Error {
  return e instanceof Error && CODES.has(e.message) ? new Error(e.message) : new Error(f);
}
export function obj(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}
export function dangerous(k: string): boolean {
  const l = k.toLowerCase();
  return (
    l === "" ||
    l === "__proto__" ||
    l === "prototype" ||
    l === "constructor" ||
    own(Object.prototype, k) ||
    own(Object.prototype, l)
  );
}
export const badKey = (k: string): boolean => dangerous(k) || RESERVED.has(k.toLowerCase());
const TOOL = /^\S(?:.{0,254}\S)?$/u;
const ACCESS_KEYS = new Set(["readOnly", "ask", "tools"]);
export const DEFAULT_MCP_ACCESS: McpAccess = { readOnly: false, ask: false, tools: {} };
function parseToolName(raw: unknown): string {
  if (typeof raw !== "string" || !TOOL.test(raw) || BAD.test(raw)) fail("invalid");
  const l = raw.toLowerCase();
  if (
    raw === "__proto__" ||
    raw === "prototype" ||
    raw === "constructor" ||
    own(Object.prototype, raw) ||
    own(Object.prototype, l) ||
    l === "__proto__" ||
    l === "prototype" ||
    l === "constructor"
  )
    fail("invalid");
  return raw;
}
export function parseMcpAccess(raw: unknown): McpAccess {
  if (!obj(raw)) fail("invalid");
  const keys = Reflect.ownKeys(raw);
  if (keys.length > 3 || keys.some((k) => typeof k !== "string" || !ACCESS_KEYS.has(k))) fail("invalid");
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(raw, k as string);
    if (!d || !("value" in d) || !d.enumerable) fail("invalid");
  }
  if (!own(raw, "readOnly") || !own(raw, "ask") || !own(raw, "tools")) fail("invalid");
  if (typeof raw.readOnly !== "boolean" || typeof raw.ask !== "boolean") fail("invalid");
  const tools = raw.tools;
  if (!obj(tools)) fail("invalid");
  const tk = Reflect.ownKeys(tools);
  if (tk.some((k) => typeof k !== "string")) fail("invalid");
  const out: Record<string, "ask" | "deny"> = {};
  for (const k of tk as string[]) {
    const d = Object.getOwnPropertyDescriptor(tools, k);
    if (!d || !("value" in d) || !d.enumerable) fail("invalid");
    const value = d.value;
    if (value !== "ask" && value !== "deny") fail("invalid");
    out[parseToolName(k)] = value;
  }
  return { readOnly: raw.readOnly, ask: raw.ask, tools: out };
}
export function stat(path: string, code: McpErrorCode) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    fail(code);
  }
}
export function parseMcpName(raw: unknown): string {
  if (typeof raw !== "string" || !NAME.test(raw) || badKey(raw)) fail("invalid");
  return raw;
}
function urlOk(raw: string): void {
  if (
    !raw ||
    raw.length > 2048 ||
    BAD.test(raw) ||
    /\s/.test(raw) ||
    !/^https?:\/\//i.test(raw) ||
    /[?#\\]/.test(raw)
  )
    fail("invalid");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    fail("invalid");
  }
  if (
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    !u.hostname ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    fail("invalid");
  if ((raw.slice(raw.indexOf("//") + 2).split("/", 1)[0] ?? "").includes("@")) fail("invalid");
}
export function parseMcpAddInput(raw: unknown): McpAddInput {
  if (!obj(raw) || !own(raw, "name")) fail("invalid");
  const keys = Object.keys(raw),
    name = parseMcpName(raw.name);
  if (Reflect.ownKeys(raw).length !== keys.length) fail("invalid");
  const hu = own(raw, "url"),
    hc = own(raw, "command"),
    ha = own(raw, "args"),
    hacc = own(raw, "access");
  const extra = (allowed: string[]) =>
    keys.some((k) => k !== "name" && k !== "access" && !allowed.includes(k));
  if (hu && !hc && !ha) {
    if (extra(["url"]) || typeof raw.url !== "string") fail("invalid");
    urlOk(raw.url);
    if (!hacc) return { name, url: raw.url };
    return { name, url: raw.url, access: parseMcpAccess(raw.access) };
  }
  if (!hu && hc && ha) {
    if (extra(["command", "args"])) fail("invalid");
    const command = raw.command,
      args = raw.args;
    if (
      typeof command !== "string" ||
      command.trim() === "" ||
      command.length > 4096 ||
      BAD.test(command) ||
      !Array.isArray(args) ||
      args.length > 256 ||
      JSON.stringify([command, ...args]).length > 4096
    )
      fail("invalid");
    const out: string[] = [];
    for (const arg of args) {
      if (typeof arg !== "string" || arg.length > 4096 || BAD.test(arg)) fail("invalid");
      out.push(arg);
    }
    if (!hacc) return { name, command, args: out };
    return { name, command, args: out, access: parseMcpAccess(raw.access) };
  }
  fail("invalid");
}
