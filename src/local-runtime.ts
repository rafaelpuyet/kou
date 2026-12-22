// On-demand runtime for local ONNX models. The desktop installer ships only the core server;
// the native model runtime (transformers.js, ONNX Runtime and VAD) is downloaded from a signed
// release asset the first time a local model is needed and kept under DATA_DIR.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { downloadRuntime, installRuntimePackages } from "./local-runtime-download.js";
import { PRODUCT_VERSION } from "./version.js";
import {
  defaultRuntimeManifestPath,
  readPointer,
  readRuntimePackagesManifest,
  sha256Hex,
  usableRuntime,
  writeRuntimePointer,
  type LocalRuntimeOptions,
} from "./local-runtime-files.js";

export type { LocalRuntimeOptions } from "./local-runtime-files.js";

let configuredDataDir: string | null = null;
const pending = new Map<string, Promise<string>>();

/** Points the on-demand runtime at `<dataDir>/runtime`. Called once by the composition root. */
export function configureLocalRuntime(dataDir: string): void {
  configuredDataDir = dataDir;
}

/** Makes the local model runtime available and returns its directory under DATA_DIR. */
export async function ensureLocalRuntime(opts: LocalRuntimeOptions = {}): Promise<string> {
  const dataDir = opts.dataDir ?? configuredDataDir;
  if (dataDir === null || dataDir === "") throw new Error("The local model runtime is not configured.");
  const runtimeRoot = join(dataDir, "runtime");
  const pointer = readPointer(runtimeRoot);
  if (pointer !== null && pointer.productVersion === PRODUCT_VERSION) return pointer.dir;
  const key = resolve(dataDir);
  const existing = pending.get(key);
  if (existing !== undefined) return existing;
  const task = (async () => {
    const manifestPath = opts.runtimeManifestPath ?? defaultRuntimeManifestPath();
    // An app update keeps the bundled manifest and the runtime next to the user data: when the
    // same packages are already installed, reuse them without touching the network.
    if (manifestPath !== null && existsSync(manifestPath)) {
      try {
        const manifest = readRuntimePackagesManifest(manifestPath);
        const hash = sha256Hex(Buffer.from(JSON.stringify(manifest)));
        const targetDir = join(runtimeRoot, hash);
        if (usableRuntime(targetDir, runtimeRoot)) {
          writeRuntimePointer(runtimeRoot, targetDir, hash);
          return targetDir;
        }
      } catch {
        // A broken manifest falls through to the signed feed and the normal install error.
      }
    }
    try {
      return await downloadRuntime(dataDir, runtimeRoot, opts, pointer);
    } catch (feedError) {
      if (manifestPath === null || !existsSync(manifestPath)) throw feedError;
      return installRuntimePackages(runtimeRoot, manifestPath, opts);
    }
  })().finally(() => {
    pending.delete(key);
  });
  pending.set(key, task);
  return task;
}

function pickEntry(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || depth >= 5) return undefined;
  const record = value as Record<string, unknown>;
  for (const condition of ["import", "default", "require", "node"]) {
    if (!(condition in record)) continue;
    const entry = pickEntry(record[condition], depth + 1);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

function packageEntry(pkgDir: string): string {
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    exports?: unknown;
    module?: unknown;
    main?: unknown;
  };
  let entry: string | undefined;
  if (pkg.exports !== undefined) {
    const exportsField = pkg.exports;
    if (typeof exportsField === "object" && exportsField !== null && "." in (exportsField as Record<string, unknown>)) {
      entry = pickEntry((exportsField as Record<string, unknown>)["."]);
    } else {
      const node =
        typeof exportsField === "object" && exportsField !== null
          ? (exportsField as Record<string, unknown>)["node"]
          : undefined;
      entry = pickEntry(node) ?? pickEntry(exportsField);
    }
  }
  if (entry === undefined) {
    if (typeof pkg.module === "string" && pkg.module !== "") entry = pkg.module;
    else if (typeof pkg.main === "string" && pkg.main !== "") entry = pkg.main;
    else entry = "index.js";
  }
  return resolve(pkgDir, entry);
}

function isMissingModule(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

/** Imports a packaged dependency, falling back to the downloaded local-model runtime. */
export async function loadLocalRuntimeModule<T = unknown>(
  name: string,
  opts: LocalRuntimeOptions = {},
): Promise<T> {
  try {
    return (await import(name)) as T;
  } catch (err) {
    if (!isMissingModule(err)) throw err;
  }
  const root = await ensureLocalRuntime(opts);
  const pkgDir = join(root, "node_modules", ...name.split("/"));
  return (await import(pathToFileURL(packageEntry(pkgDir)).href)) as T;
}
