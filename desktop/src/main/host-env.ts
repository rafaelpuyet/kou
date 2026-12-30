import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HostConfig } from "../shared/types";
import {
  isDir,
  isFile,
  linkedSourceRefs,
  normalizeHostConfig,
  sourceRef,
  type HostConfigRuntime,
} from "./host-config";
import { keyedProviders } from "./host-providers";
import type { Launch } from "./host-runtime";

export interface HostEnvSource extends HostConfigRuntime {
  packaged: boolean;
  appRoot: string;
  serverDir: string | null;
  config: HostConfig | null;
}

export interface HostEnvRuntime extends HostEnvSource {
  dataDir(serverDir: string): string;
  findServerDir(): string | null;
  resolveLaunch(serverDir: string | null): Launch | null;
  childEnvironment(): NodeJS.ProcessEnv;
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveDataDir(host: HostEnvSource, serverDir: string): string {
  const configured = process.env.KOU_DESKTOP_DATA_DIR?.trim();
  if (configured) return resolve(configured);
  if (host.packaged) {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(localAppData, "kou", "server", "data");
  }
  return join(serverDir, "data");
}

/** The server executable of an install, or the newest build of a source checkout. */
function nativeServer(dir: string): string | null {
  const installed = join(dir, "KouServer.exe");
  if (isFile(installed) && !isFile(join(dir, "dist", "index.js"))) return installed;
  const name = process.platform === "win32" ? "kou.exe" : "kou";
  const builds = ["release", "debug"].map((profile) => join(dir, "target", profile, name)).filter(isFile);
  return builds.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

export function findServerDir(host: HostEnvSource): string | null {
  const candidates: string[] = [];
  const configured = process.env.KOU_SERVER_DIR?.trim();
  if (configured) candidates.push(configured);
  const exeDir = dirname(process.execPath);
  candidates.push(join(exeDir, "server"));
  if (host.packaged) candidates.push(join(process.resourcesPath, "server"));
  if (!host.packaged) {
    candidates.push(join(host.appRoot, "server"));
    candidates.push(resolve(host.appRoot, ".."));
  }
  for (const dir of candidates) {
    if (!isDir(dir)) continue;
    if (nativeServer(dir) || isFile(join(dir, "dist", "index.js")) || isFile(join(dir, "src", "index.ts"))) {
      return dir;
    }
  }
  return null;
}

export function resolveLaunch(host: HostEnvSource, serverDir: string | null): Launch | null {
  if (!serverDir) return null;
  // Packaged installs keep kou.config.json and data under %LOCALAPPDATA%\kou\server,
  // so the server runs with that folder as cwd.
  const packagedCwd = dirname(resolveDataDir(host, serverDir));
  const native = nativeServer(serverDir);
  if (native) return { executable: native, args: [], cwd: host.packaged ? packagedCwd : serverDir };
  const exeDir = dirname(process.execPath);
  const runtimeCandidates = [
    join(exeDir, "KouServer.exe"),
    join(serverDir, "KouServer.exe"),
    join(exeDir, "node.exe"),
    join(serverDir, "node.exe"),
    join(exeDir, "node", "node.exe"),
  ];
  const runtime = process.env.KOU_NODE?.trim() || runtimeCandidates.find(isFile) || "node";
  const compiled = isFile(join(serverDir, "dist", "index.js"));
  if (!compiled && !isFile(join(serverDir, "src", "index.ts"))) return null;
  if (host.packaged && compiled) {
    return {
      executable: runtime,
      args: [join(serverDir, "dist", "index.js")],
      cwd: packagedCwd,
    };
  }
  return {
    executable: runtime,
    args: compiled ? ["dist/index.js"] : ["--import", "tsx", "src/index.ts"],
    cwd: serverDir,
  };
}

/** Environment variables a HostConfig may pass to the server child: fixed keys only. */
const EXTRA_KEYS = new Set([
  "OPENCODE_GO_API_KEY",
  "KOU_CONNECTOR",
  "KOU_CONNECTOR_SOURCE",
  "KOU_CONNECTOR_SOURCES",
  "FALLBACK_MODEL",
]);

export function configEnvironment(config: HostConfig): Record<string, string> {
  const env: Record<string, string> = {};
  const linked = linkedSourceRefs(config).length > 0;
  const clean = linked ? normalizeHostConfig(config) : config;
  if (typeof clean.provider === "string" && clean.provider.trim()) env.PROVIDER = clean.provider.trim();
  if (typeof clean.baseUrl === "string" && clean.baseUrl.trim()) env.BASE_URL = clean.baseUrl.trim();
  if (typeof clean.model === "string" && clean.model.trim()) env.MODEL = clean.model.trim();
  if (!linked && typeof clean.apiKey === "string" && clean.apiKey.trim()) {
    const key = clean.apiKey.trim();
    env.API_KEY = key;
    if (clean.provider === "oc-go" || clean.provider === "opencode") env.OPENCODE_GO_API_KEY = key;
  }
  for (const [key, value] of Object.entries(clean.extra ?? {})) {
    if (typeof key !== "string" || typeof value !== "string") continue;
    const name = key.trim();
    if (EXTRA_KEYS.has(name) && value.trim()) env[name] = value.trim();
  }
  const connector = trimmed(clean.connector);
  const source = trimmed(clean.source);
  if (connector && source) {
    env.KOU_CONNECTOR = connector;
    env.KOU_CONNECTOR_SOURCE = sourceRef(source, connector) ?? source;
  }
  const sources = linkedSourceRefs(clean);
  if (sources.length > 0) env.KOU_CONNECTOR_SOURCES = sources.join(",");
  if (clean.fallback?.trim()) env.FALLBACK_MODEL = clean.fallback.trim();
  return env;
}

/** Connector sources of the active and saved providers: a fallback may belong to another
 *  synced provider whose credential still has to reach the server child. */
export function connectorSources(
  config: HostConfig | null,
  savedProviders: HostConfig[],
): string[] {
  const sources = new Set<string>();
  for (const item of [config, ...savedProviders]) {
    if (item === null) continue;
    for (const source of linkedSourceRefs(item)) sources.add(source);
  }
  return [...sources];
}

export function dotEnvEnvironment(): Record<string, string> {
  const keys = new Set(["OPENCODE_GO_API_KEY", "MODEL", "PROVIDER", "BASE_URL"]);
  const env: Record<string, string> = {};
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  const file = join(home, ".kou", ".env");
  try {
    if (!existsSync(file)) return env;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#") || !clean.includes("=")) continue;
      const cut = clean.indexOf("=");
      const key = clean.slice(0, cut).trim();
      const value = clean
        .slice(cut + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (keys.has(key) && value) env[key] = value;
    }
  } catch {
    // Missing or unreadable .env just means no fallback values.
  }
  return env;
}

export function childEnvironment(host: HostEnvSource): NodeJS.ProcessEnv {
  const extra: Record<string, string> = {};
  if (process.platform === "win32") {
    extra.KOU_DESKTOP_HOST = "1";
    extra.KOU_BROWSER_CHANNEL = "msedge";
    // The server runs the person's Node scripts with this program, so they need no Node of their own.
    extra.KOU_NODE = process.execPath;
  }
  if (host.config) {
    Object.assign(extra, configEnvironment(host.config));
  } else {
    Object.assign(extra, dotEnvEnvironment());
  }
  const sources = connectorSources(host.config, host.savedProviders);
  if (sources.length > 0) extra.KOU_CONNECTOR_SOURCES = sources.join(",");
  const keyed = keyedProviders(host.config, host.savedProviders);
  if (keyed.length > 0) extra.KOU_PROVIDERS = JSON.stringify(keyed);
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (process.env.KOU_DESKTOP_DATA_DIR?.trim()) {
    env.DATA_DIR = resolve(process.env.KOU_DESKTOP_DATA_DIR.trim());
  } else if (host.packaged && host.serverDir) {
    env.DATA_DIR = resolveDataDir(host, host.serverDir);
  }
  return env;
}
