import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomicSync } from "../atomic.js";
import { PRODUCT_VERSION } from "../version.js";

const POINTER_FILE = "current.json";

const REQUIRED_RUNTIME_FILES = [
  "@huggingface/transformers/package.json",
  "@huggingface/transformers/dist/transformers.node.mjs",
  "@huggingface/transformers/node_modules/onnxruntime-node/package.json",
  "@huggingface/transformers/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime_binding.node",
  "@huggingface/transformers/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll",
  "onnxruntime-node/package.json",
  "onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node",
  "onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll",
  "@ricky0123/vad-node/package.json",
];

export interface LocalRuntimeOptions {
  dataDir?: string;
  feedUrl?: string;
  updatePublicKey?: string;
  fetchImpl?: typeof fetch;
  extract?: (archive: string, dest: string) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Bundled manifest of npm packages that make up the local-model runtime. */
  runtimeManifestPath?: string;
}

interface RuntimePackageEntry {
  dir: string;
  resolved: string;
  integrity: string;
}

export interface RuntimePackagesManifest {
  packages: RuntimePackageEntry[];
}

export function hasRuntimeFiles(dir: string): boolean {
  const modules = join(dir, "node_modules");
  return REQUIRED_RUNTIME_FILES.every((relative) => existsSync(join(modules, ...relative.split("/"))));
}

export function usableRuntime(dir: string, runtimeRoot: string): boolean {
  const resolvedDir = resolve(dir);
  const resolvedRoot = resolve(runtimeRoot);
  if (resolvedDir !== resolvedRoot && !resolvedDir.startsWith(`${resolvedRoot}${sep}`)) return false;
  return hasRuntimeFiles(resolvedDir);
}

export function readPointer(
  runtimeRoot: string,
): { dir: string; sha256?: string; productVersion?: string } | null {
  try {
    const raw = JSON.parse(readFileSync(join(runtimeRoot, POINTER_FILE), "utf8")) as {
      dir?: unknown;
      sha256?: unknown;
      productVersion?: unknown;
    };
    if (typeof raw.dir !== "string" || !usableRuntime(raw.dir, runtimeRoot)) return null;
    return {
      dir: resolve(raw.dir),
      ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256 } : {}),
      ...(typeof raw.productVersion === "string" ? { productVersion: raw.productVersion } : {}),
    };
  } catch {
    return null;
  }
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function writeRuntimePointer(runtimeRoot: string, dir: string, sha256: string): void {
  mkdirSync(runtimeRoot, { recursive: true });
  writeFileAtomicSync(
    join(runtimeRoot, POINTER_FILE),
    `${JSON.stringify({ dir, sha256, productVersion: PRODUCT_VERSION }, null, 2)}\n`,
    0o600,
  );
}

/** The runtime-packages.json that packaging places next to the compiled server, when present. */
export function defaultRuntimeManifestPath(): string | null {
  const candidate = join(dirname(fileURLToPath(import.meta.url)), "../..", "runtime-packages.json");
  return existsSync(candidate) ? candidate : null;
}

function safePackageDir(dir: string): boolean {
  if (dir === "" || dir.startsWith("/") || dir.includes("\\") || /^[A-Za-z]:/.test(dir)) return false;
  return dir.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export function readRuntimePackagesManifest(path: string): RuntimePackagesManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("The local runtime package manifest is invalid.");
  }
  const list = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["packages"] : undefined;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("The local runtime package manifest is invalid.");
  }
  const packages: RuntimePackageEntry[] = [];
  for (const item of list) {
    const record = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    const dir = record["dir"];
    const resolved = record["resolved"];
    const integrity = record["integrity"];
    if (
      typeof dir !== "string" ||
      !safePackageDir(dir) ||
      typeof resolved !== "string" ||
      typeof integrity !== "string" ||
      integrity.trim() === ""
    ) {
      throw new Error("The local runtime package manifest is invalid.");
    }
    let url: URL;
    try {
      url = new URL(resolved);
    } catch {
      throw new Error("The local runtime package manifest is invalid.");
    }
    if (url.protocol !== "https:") throw new Error("The local runtime package manifest is invalid.");
    packages.push({ dir, resolved, integrity });
  }
  return { packages };
}

export function matchesIntegrity(bytes: Buffer, integrity: string): boolean {
  const expected = integrity
    .trim()
    .split(/\s+/)
    .find((part) => part.startsWith("sha512-"))
    ?.slice("sha512-".length);
  if (expected === undefined || expected === "") return false;
  return createHash("sha512").update(bytes).digest("base64") === expected;
}
