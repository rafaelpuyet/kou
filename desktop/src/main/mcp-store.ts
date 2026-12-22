import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { McpAccess, McpAddInput } from "../shared/types";
import {
  DEFAULT_MCP_ACCESS,
  NAME,
  badKey,
  clean,
  dangerous,
  fail,
  obj,
  own,
  parseMcpAccess,
  parseMcpAddInput,
  parseMcpName,
  priv,
  stat,
} from "./mcp-parse";

function validEntry(v: unknown): boolean {
  if (typeof v === "string") return v.trim() !== "";
  if (!obj(v)) return false;
  const c = own(v, "command"),
    u = own(v, "url");
  if (!c && !u) return false;
  if (c && (typeof v.command !== "string" || v.command.trim() === "")) return false;
  if (u && (typeof v.url !== "string" || v.url.trim() === "")) return false;
  if (own(v, "args") && (!Array.isArray(v.args) || v.args.some((a) => typeof a !== "string")))
    return false;
  const sm = (m: unknown) => obj(m) && Object.values(m).every((x) => typeof x === "string");
  return !(
    (own(v, "env") && !sm(v.env)) ||
    (own(v, "headers") && !sm(v.headers)) ||
    (own(v, "cwd") && typeof v.cwd !== "string")
  );
}
function parseManifest(v: unknown): {
  root: Record<string, unknown>;
  map: Record<string, unknown>;
  names: string[];
} {
  if (!obj(v) || Object.keys(v).some(dangerous)) fail("manifest");
  const hs = own(v, "servers"),
    hm = own(v, "mcpServers");
  if (hs && hm) fail("manifest");
  let map: Record<string, unknown>;
  if (hs || hm) {
    const inner = hs ? v.servers : v.mcpServers;
    if (!obj(inner)) fail("manifest");
    map = inner;
  } else map = v;
  const seen = new Set<string>(),
    names: string[] = [];
  for (const k of Object.keys(map)) {
    if (priv(k) && !validEntry(map[k])) continue;
    const l = k.toLowerCase();
    if (badKey(k) || seen.has(l) || !validEntry(map[k])) fail("manifest");
    seen.add(l);
    if (NAME.test(k)) names.push(k);
  }
  return { root: v, map, names };
}
function readManifest(
  dir: string,
): { root: Record<string, unknown>; map: Record<string, unknown>; names: string[] } | null {
  const path = join(dir, "mcp.json"),
    st = stat(path, "manifest");
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) fail("manifest");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("manifest");
  }
  return parseManifest(parsed);
}
function requireDir(raw: string): string {
  const st = typeof raw === "string" && raw.trim() !== "" ? stat(raw, "unavailable") : undefined;
  if (!st || st.isSymbolicLink() || !st.isDirectory()) fail("unavailable");
  return raw;
}
function safeFile(dir: string, name: string): string {
  const path = join(dir, name),
    st = stat(path, "unavailable");
  if (st && (st.isSymbolicLink() || !st.isFile())) fail("manifest");
  return path;
}
function writeManifest(dir: string, root: Record<string, unknown>): void {
  const path = safeFile(dir, "mcp.json"),
    tmp = join(dir, `.mcp.json.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    safeFile(dir, "mcp.json");
    renameSync(tmp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}
function touch(dir: string): void {
  const path = safeFile(dir, "mcp.reload");
  let st = stat(path, "unavailable");
  if (!st) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") fail("unavailable");
      st = stat(path, "unavailable");
      if (!st || st.isSymbolicLink() || !st.isFile()) fail("manifest");
    }
  }
  const when = new Date(Math.max(Date.now(), st.mtimeMs + 1));
  try {
    utimesSync(path, when, when);
  } catch {
    fail("unavailable");
  }
}
export async function listMcpServers(dataDir: string): Promise<string[]> {
  try {
    const ctx = readManifest(requireDir(dataDir));
    return ctx ? ctx.names : [];
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
export async function addMcpServer(dataDir: string, raw: unknown): Promise<void> {
  try {
    const dir = requireDir(dataDir),
      input = parseMcpAddInput(raw),
      ctx = readManifest(dir);
    safeFile(dir, "mcp.reload");
    const root = ctx?.root ?? { mcpServers: {} },
      map = ctx?.map ?? (root.mcpServers as Record<string, unknown>);
    if (Object.keys(map).some((k) => k.toLowerCase() === input.name.toLowerCase())) fail("duplicate");
    const entry: Record<string, unknown> =
      "url" in input ? { url: input.url } : { command: input.command, args: [...input.args] };
    if (input.access) entry.kouAccess = parseMcpAccess(input.access);
    map[input.name] = entry;
    writeManifest(dir, root);
    touch(dir);
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
function managedEntry(
  ctx: { root: Record<string, unknown>; map: Record<string, unknown> },
  name: string,
): Record<string, unknown> {
  if (!own(ctx.map, name)) fail("invalid");
  const value = ctx.map[name];
  if (typeof value === "string") {
    const url = value.trim();
    if (!url) fail("invalid");
    return { url: value };
  }
  if (!obj(value)) fail("invalid");
  return value;
}
export async function getMcpAccess(dataDir: string, raw: unknown): Promise<McpAccess> {
  try {
    const dir = requireDir(dataDir),
      name = parseMcpName(raw),
      ctx = readManifest(dir);
    if (!ctx) fail("invalid");
    const entry = managedEntry(ctx, name);
    if (!own(entry, "kouAccess")) return { ...DEFAULT_MCP_ACCESS, tools: {} };
    return parseMcpAccess(entry.kouAccess);
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
export async function setMcpAccess(dataDir: string, raw: unknown, rawAccess: unknown): Promise<void> {
  try {
    const dir = requireDir(dataDir),
      name = parseMcpName(raw),
      access = parseMcpAccess(rawAccess),
      ctx = readManifest(dir);
    if (!ctx) fail("invalid");
    ctx.map[name] = { ...managedEntry(ctx, name), kouAccess: access };
    writeManifest(dir, ctx.root);
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
export async function removeMcpServer(dataDir: string, raw: unknown): Promise<void> {
  try {
    const dir = requireDir(dataDir),
      name = parseMcpName(raw),
      ctx = readManifest(dir);
    if (!ctx || !own(ctx.map, name)) fail("invalid");
    safeFile(dir, "mcp.reload");
    delete ctx.map[name];
    writeManifest(dir, ctx.root);
    touch(dir);
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
export async function reloadMcpServers(dataDir: string): Promise<void> {
  try {
    const dir = requireDir(dataDir);
    readManifest(dir);
    touch(dir);
  } catch (error) {
    throw clean(error, "unavailable");
  }
}
export class McpManager {
  constructor(private readonly getDataDir: () => string | null) {}
  private dir(): string {
    let dir: string | null = null;
    try {
      dir = this.getDataDir();
    } catch {
      fail("unavailable");
    }
    if (typeof dir !== "string" || dir.trim() === "") fail("unavailable");
    return dir;
  }
  async list(): Promise<string[]> {
    return listMcpServers(this.dir());
  }
  async add(input: McpAddInput): Promise<void> {
    return addMcpServer(this.dir(), input);
  }
  async remove(name: string): Promise<void> {
    return removeMcpServer(this.dir(), name);
  }
  async reload(): Promise<void> {
    return reloadMcpServers(this.dir());
  }
  async access(name: string): Promise<McpAccess> {
    return getMcpAccess(this.dir(), name);
  }
  async setAccess(name: string, access: McpAccess): Promise<boolean> {
    await setMcpAccess(this.dir(), name, access);
    return true;
  }
}
