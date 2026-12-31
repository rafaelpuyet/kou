import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { safeStorage } from "electron";
import type { HostConfig } from "../shared/types";
import { separateProviders } from "./host-providers";
import { writeJsonFile } from "./storage";

export const LOCAL_SERVER_URL = "http://127.0.0.1:8788";

export const WAIT_FOR_HEALTH_MS = 60_000;
export const POLL_STEP_MS = 100;
export const HEALTH_STEP_MS = 20_000;
export const STABLE_AFTER_MS = 60_000;
export const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];
export const HEALTH_FAILURE_LIMIT = 3;

const PAIR_LINE = /Pair phone.*?code[=:\s]+([A-Za-z0-9]{6,12})/i;

export interface HostConfigRuntime {
  readonly configPath: string;
  savedProviders: HostConfig[];
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function readJson(path: string): unknown {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function currentPairCodeFromDb(
  dataDir: string,
  now: number,
): { code: string; expiresAt: number | null } | null {
  const file = join(dataDir, "kou.db");
  if (!existsSync(file)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const row = db
      .prepare("SELECT code, expires_at AS expiresAt FROM push_codes WHERE expires_at > ? ORDER BY rowid DESC LIMIT 1")
      .get(now) as { code?: unknown; expiresAt?: unknown } | undefined;
    if (!row || typeof row.code !== "string" || !row.code.trim()) return null;
    return {
      code: row.code.trim(),
      expiresAt: typeof row.expiresAt === "number" ? row.expiresAt : null,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

export function tunnelUrlFrom(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const url = (raw as { url?: unknown }).url;
  if (typeof url === "string" && url.trim()) return url.trim();
  const hostname = (raw as { hostname?: unknown }).hostname;
  if (typeof hostname === "string" && hostname.trim()) return `https://${hostname.trim()}`;
  return null;
}

export function matchPairLine(line: string): string | undefined {
  return PAIR_LINE.exec(line)?.[1]?.toUpperCase();
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function sourceRef(source: string, connector: string): string | null {
  const value = source.trim();
  if (!value) return null;
  if (value.includes(":")) return value;
  return connector ? `${connector}:${value}` : value;
}

export function linkedSourceRefs(config: HostConfig): string[] {
  const extra = config.extra;
  const connector = trimmed(config.connector) || trimmed(extra?.KOU_CONNECTOR);
  const refs: string[] = [];
  const add = (raw: unknown) => {
    const source = trimmed(raw);
    if (!source) return;
    const ref = sourceRef(source, connector);
    if (ref && !refs.includes(ref)) refs.push(ref);
  };
  if (Array.isArray(config.sources)) {
    for (const source of config.sources) add(source);
  }
  for (const source of trimmed(extra?.KOU_CONNECTOR_SOURCES).split(",")) add(source);
  add(config.source);
  add(extra?.KOU_CONNECTOR_SOURCE);
  return refs;
}

/** Linked providers carry only credential references; manual providers keep their own key. */
export function normalizeHostConfig(config: HostConfig): HostConfig {
  if (!config || typeof config !== "object") return config;
  const refs = linkedSourceRefs(config);
  if (refs.length === 0) return config;
  const extra = config.extra;
  const connector =
    trimmed(config.connector) ||
    trimmed(extra?.KOU_CONNECTOR) ||
    (refs[0]?.includes(":") ? (refs[0].split(":")[0] ?? "") : "");
  const source =
    sourceRef(trimmed(config.source) || trimmed(extra?.KOU_CONNECTOR_SOURCE), connector) ??
    refs[0] ??
    "";
  const fallback = trimmed(config.fallback) || trimmed(extra?.FALLBACK_MODEL);
  const { extra: _extra, ...rest } = config;
  return {
    ...rest,
    apiKey: "",
    ...(connector ? { connector } : {}),
    ...(source ? { source } : {}),
    ...(fallback ? { fallback } : {}),
    sources: refs,
  };
}

export function loadHostConfig(runtime: HostConfigRuntime): HostConfig | null {
  const stored = readJson(runtime.configPath) as { data?: string } | null;
  if (!stored?.data || !safeStorage.isEncryptionAvailable()) return null;
  try {
    const parsed = JSON.parse(safeStorage.decryptString(Buffer.from(stored.data, "base64")));
    if (typeof parsed !== "object" || !parsed) return null;
    const { savedProviders, ...rawConfig } = parsed as { savedProviders?: unknown };
    const config = normalizeHostConfig(rawConfig as HostConfig);
    const saved = separateProviders(
      config,
      (Array.isArray(savedProviders) ? savedProviders : [])
        .filter(
          (item): item is HostConfig =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        )
        .map(normalizeHostConfig),
    );
    runtime.savedProviders = saved;
    if (JSON.stringify(parsed) !== JSON.stringify({ ...config, savedProviders: saved })) {
      migrateHostConfigFile(runtime, config);
    }
    return config;
  } catch {
    return null;
  }
}

export function migrateHostConfigFile(runtime: HostConfigRuntime, config: HostConfig): void {
  const backupPath = `${runtime.configPath}.bak`;
  let backedUp = false;
  try {
    if (existsSync(runtime.configPath)) {
      copyFileSync(runtime.configPath, backupPath);
      backedUp = true;
    }
    persistHostConfig(runtime, config);
  } catch {
    if (!backedUp) return;
    try {
      if (existsSync(backupPath)) copyFileSync(backupPath, runtime.configPath);
    } catch {
      // Leave the original file untouched when it cannot be restored.
    }
  }
}

export function persistHostConfig(runtime: HostConfigRuntime, config: HostConfig): void {
  const clean = normalizeHostConfig(config);
  runtime.savedProviders = separateProviders(clean, runtime.savedProviders.map(normalizeHostConfig));
  if (safeStorage.isEncryptionAvailable()) {
    const saved = runtime.savedProviders;
    const encrypted = safeStorage
      .encryptString(JSON.stringify({ ...clean, savedProviders: saved }))
      .toString("base64");
    writeJsonFile(runtime.configPath, { data: encrypted });
    return;
  }
  // Without OS-backed encryption the config is only kept for this session.
}
