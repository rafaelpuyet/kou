import { mkdir } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { log, redact } from "../logger.js";
// `../env.js` loads the `.env` file as a side effect and is imported first.
import { processEnv } from "../env.js";
import { ConfigSchema, defaults, type KouConfig } from "./schema.js";
import { migrateLegacyModelConfig, needsModelProfileMigration } from "./migrate-model-profiles.js";
import { migrateLegacyViewPermissions, needsViewPermissionMigration } from "./migrate-view-permissions.js";

export type { KouConfig } from "./schema.js";
export { resolveTimezone } from "./timezone.js";

type DeepPartial<T> = T extends object
  ? { [K in keyof T]?: DeepPartial<T[K]> }
  : T;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge<T>(base: T, override: DeepPartial<T>): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override as T) ?? base;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    if (v === undefined) continue;
    const b = (base as Record<string, unknown>)[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

const CONFIG_FILE = "kou.config.json";

/** Absolute path of the global configuration file for `cwd`. */
export function configFilePath(cwd = process.cwd()): string {
  return resolve(cwd, CONFIG_FILE);
}

function readJsonFile(path: string): DeepPartial<KouConfig> {
  if (!existsSync(path)) return {};
  // A Docker bind-mount of a missing host file leaves a *directory* at the mount point: an absent
  // config, not a corrupt one. Warn with the remedy instead of aborting on EISDIR.
  if (!statSync(path).isFile()) {
    log.warn(
      `[config] ${path} is a directory, not a file: a bind-mount of a missing host kou.config.json ` +
        `leaves one behind. Ignoring it (cp kou.config.example.json kou.config.json).`,
    );
    return {};
  }
  const raw = readFileSync(path, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Name the file: a bare SyntaxError at boot gives no clue which config broke.
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  // A non-object config aborts boot (a wrong-typed value inside one does not).
  if (!isPlainObject(parsed)) throw new Error(`${path} is not a valid configuration object`);
  return parsed as DeepPartial<KouConfig>;
}

/** Keys the schema understands; anything else is a typo it would strip silently. */
const KNOWN_TOP_LEVEL_KEYS = new Set([
  "modelProfiles", "decisionModel", "contextWindow", "compactionThreshold", "dataDir", "memoryDir", "timezone",
  "permissions", "memory", "gateway",
  "review", "embeddings", "reranker", "mcp", "mcpServers",
  "subagents", "voice", "curator",
]);

function warnUnknownKeys(cfg: DeepPartial<KouConfig>): void {
  const unknown = Object.keys(cfg as Record<string, unknown>).filter(
    (k) => !KNOWN_TOP_LEVEL_KEYS.has(k) && !k.startsWith("$"),
  );
  if (unknown.length > 0) {
    log.warn(`[config] ignoring unknown kou.config.json key(s): ${unknown.join(", ")}`);
  }
}

function formatValue(v: unknown): string {
  try {
    return redact(JSON.stringify(v) ?? String(v));
  } catch {
    return redact(String(v));
  }
}

function valueAtPath(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const key of path) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Resets the value at `path` to its default so the next parse reaches the next offending key.
 * When an array is an intermediate node, the whole array is reset: an element cannot be
 * addressed by key without leaving a hole, and the default array is the only safe value. */
function resetAtPath(root: Record<string, unknown>, base: Record<string, unknown>, path: readonly string[]): void {
  if (path.length === 0) return;
  let node = root;
  let defNode = base;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i] as string;
    const next = node[key];
    const def = defNode[key];
    if (typeof next !== "object" || next === null) return;
    if (Array.isArray(next)) {
      if (Object.hasOwn(defNode, key)) node[key] = structuredClone(def);
      else delete node[key];
      return;
    }
    node = next as Record<string, unknown>;
    defNode = typeof def === "object" && def !== null && !Array.isArray(def)
      ? (def as Record<string, unknown>)
      : {};
  }
  const last = path[path.length - 1] as string;
  if (Object.hasOwn(defNode, last)) node[last] = structuredClone(defNode[last]);
  else delete node[last];
}

/** Tolerant parse: each offending path falls back to its default behind a warning; boot never aborts. */
function parseTolerant(merged: DeepPartial<KouConfig>): KouConfig {
  const candidate = structuredClone(merged) as Record<string, unknown>;
  const base = defaults as unknown as Record<string, unknown>;
  for (let guard = 0; guard < 100; guard += 1) {
    const result = ConfigSchema.safeParse(candidate);
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    if (issue === undefined) break;
    const path = issue.path.map((p) => String(p));
    const key = path.length === 0 ? "(root)" : path.join(".");
    log.warn(`[config] ignoring invalid value for "${key}" (${formatValue(valueAtPath(candidate, path))}): using the default`);
    resetAtPath(candidate, base, path);
  }
  // Defensive: an unfixable shape still boots on the shipped defaults.
  return ConfigSchema.parse(defaults);
}

export function loadConfig(cwd = process.cwd()): KouConfig {
  const path = configFilePath(cwd);
  let fileCfg = readJsonFile(path) as unknown as Record<string, unknown>;
  if (needsModelProfileMigration(fileCfg)) {
    fileCfg = migrateLegacyModelConfig(cwd, fileCfg, path);
  }
  if (needsViewPermissionMigration(fileCfg)) {
    fileCfg = migrateLegacyViewPermissions(fileCfg, path);
  }
  warnUnknownKeys(fileCfg as DeepPartial<KouConfig>);

  const rawEnv = processEnv();
  const fromEnv: DeepPartial<KouConfig> = {
    ...(rawEnv["DATA_DIR"] ? { dataDir: rawEnv["DATA_DIR"] } : {}),
    ...(rawEnv["MEMORY_DIR"] ? { memoryDir: rawEnv["MEMORY_DIR"] } : {}),
    ...(rawEnv["EMBEDDINGS_BASE_URL"] || rawEnv["EMBEDDINGS_MODEL"] || rawEnv["EMBEDDINGS_API_KEY"]
      ? {
          embeddings: {
            ...(rawEnv["EMBEDDINGS_BASE_URL"] ? { baseUrl: rawEnv["EMBEDDINGS_BASE_URL"] } : {}),
            ...(rawEnv["EMBEDDINGS_MODEL"] ? { model: rawEnv["EMBEDDINGS_MODEL"] } : {}),
            ...(rawEnv["EMBEDDINGS_API_KEY"] ? { apiKey: rawEnv["EMBEDDINGS_API_KEY"] } : {}),
          },
        }
      : {}),
    ...(rawEnv["RERANKER_BASE_URL"] || rawEnv["RERANKER_MODEL"] || rawEnv["RERANKER_API_KEY"]
      ? {
          reranker: {
            ...(rawEnv["RERANKER_BASE_URL"] ? { baseUrl: rawEnv["RERANKER_BASE_URL"] } : {}),
            ...(rawEnv["RERANKER_MODEL"] ? { model: rawEnv["RERANKER_MODEL"] } : {}),
            ...(rawEnv["RERANKER_API_KEY"] ? { apiKey: rawEnv["RERANKER_API_KEY"] } : {}),
          },
        }
      : {}),
  };

  return parseTolerant(deepMerge(deepMerge(defaults, fileCfg as DeepPartial<KouConfig>), fromEnv));
}

export async function ensureDataDirs(config: KouConfig): Promise<string> {
  const dir = resolve(process.cwd(), config.dataDir);
  await mkdir(dir, { recursive: true });
  // Local MCP scripts live here; mcp.json registers them with a stdio command and args.
  await mkdir(join(dir, "tools"), { recursive: true });
  return dir;
}
