import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { compareVersions, type UpdateManifest } from "@kou/protocol";
import { log } from "../logger.js";
import type { ApplyReporter } from "./service.js";

/** Exit code that tells `scripts/serve.mjs` to start the server again right away. */
export const SERVER_RESTART_CODE = 75;

export const DEFAULT_RESTART_DELAY_MS = 400;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
export const SWAPPED_ITEMS = ["src", "packages/protocol", "package.json", "package-lock.json"];

export type ServerLayout =
  | { kind: "code-volume"; codeDir: string; baseDir: string; lockHash: string | null }
  | { kind: "app-dir"; appRoot: string; baseDir: string; lockHash: string | null };

export interface ServerInstallOptions {
  dataDir: string;
  feedUrl: string;
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  extract?: (archive: string, dest: string) => void;
  exit?: (code: number) => void;
  restartDelayMs?: number;
  /** Waits until no turn is running before swapping code. */
  waitForIdle?: () => Promise<void>;
  now?: () => number;
  nodeVersion?: string;
  downloadTimeoutMs?: number;
}

export interface ServerInstall {
  readonly layout: ServerLayout | null;
  canApply(manifest: UpdateManifest): boolean;
  apply(manifest: UpdateManifest, report: ApplyReporter): void;
}

export interface PendingCodeVolume {
  kind: "code-volume";
  version: string;
  codeDir: string;
  releaseDir: string;
  previous: string | null;
  at: number;
}

export interface PendingAppDir {
  kind: "app-dir";
  version: string;
  appRoot: string;
  backupDir: string;
  stageDir: string;
  items: Array<{ target: string; backup: string; hadBackup: boolean }>;
  at: number;
}

export type PendingUpdate = (PendingCodeVolume | PendingAppDir | { kind: "desktop"; version: string }) & { databaseBackup?: string };

function hashFileOrNull(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

function isWritableDir(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function readCurrentLink(link: string): string | null {
  try {
    const info = lstatSync(link);
    if (!info.isSymbolicLink()) return null;
    return readlinkSync(link);
  } catch {
    return null;
  }
}

/** Picks the update mechanism for the current installation, or null when it cannot update itself. */
export function detectServerLayout(opts: {
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): ServerLayout | null {
  const env = opts.env ?? process.env;
  const baseDir = resolve(opts.baseDir ?? process.cwd());
  const codeDirRaw = (env["KOU_CODE_DIR"] ?? "").trim();
  if (codeDirRaw !== "") {
    const codeDir = resolve(codeDirRaw);
    if (codeDir !== baseDir && isWritableDir(codeDir)) {
      return {
        kind: "code-volume",
        codeDir,
        baseDir,
        lockHash: hashFileOrNull(join(baseDir, "package-lock.json")),
      };
    }
  }
  // Bare metal and single-folder Docker only update when started through the supervisor.
  if (env["KOU_SERVER_UPDATE"] !== "1") return null;
  if (!isWritableDir(baseDir)) return null;
  if (!isFile(join(baseDir, "src", "index.ts"))) return null;
  if (!isFile(join(baseDir, "packages", "protocol", "package.json"))) return null;
  return {
    kind: "app-dir",
    appRoot: baseDir,
    baseDir,
    lockHash: hashFileOrNull(join(baseDir, "package-lock.json")),
  };
}

export function applyFailure(
  layout: ServerLayout | null,
  manifest: UpdateManifest,
  nodeVersion: string,
): string {
  if (layout === null) return "This instance cannot update itself.";
  const asset = manifest.server;
  if (asset === undefined) return "This update has no server package.";
  if (asset.depsHash !== undefined) {
    const local = layout.lockHash;
    if (local === null || local.toLowerCase() !== asset.depsHash.toLowerCase()) {
      return layout.kind === "code-volume"
        ? "This update needs a new Docker image."
        : "This update needs new dependencies installed.";
    }
  }
  if (asset.node !== undefined && compareVersions(nodeVersion, asset.node) < 0) {
    return `This update needs Node.js ${asset.node} or newer.`;
  }
  return "";
}

export function verifyPayload(dir: string): void {
  if (!isFile(join(dir, "src", "index.ts"))) throw new Error("The update package is incomplete.");
  if (!isFile(join(dir, "packages", "protocol", "dist", "index.js"))) {
    throw new Error("The update package is incomplete.");
  }
  if (!isFile(join(dir, "package.json"))) throw new Error("The update package is incomplete.");
}

export function extractTarGz(archive: string, dest: string): void {
  const candidates =
    process.platform === "win32"
      ? [join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe"), "tar"]
      : ["tar"];
  for (const command of candidates) {
    const listing = spawnSync(command, ["-tzf", archive], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (listing.error !== undefined || listing.status !== 0) continue;
    const entries = listing.stdout.split(/\r?\n/).filter((entry) => entry.trim() !== "");
    if (entries.length === 0) continue;
    for (const entry of entries) {
      if (
        entry.startsWith("/") ||
        entry.startsWith("\\") ||
        /^[A-Za-z]:/.test(entry) ||
        entry.split(/[\\/]/).some((part) => part === "..")
      ) {
        throw new Error("The update package contains unsafe paths.");
      }
    }
    const types = spawnSync(command, ["-tvzf", archive], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (types.error === undefined && types.status === 0 && /^[lh]/m.test(types.stdout)) {
      throw new Error("The update package contains unsafe paths.");
    }
    const result = spawnSync(command, ["-xzf", archive, "-C", dest], { encoding: "utf8" });
    if (result.error === undefined && result.status === 0) return;
  }
  throw new Error("The update package could not be extracted.");
}

export function pendingPath(dataDir: string): string {
  return join(dataDir, "update", "pending.json");
}

/** Called once the server booted from the updated code: drops the backup and old releases. */
export function markUpdateHealthy(dataDir: string, version: string): void {
  const file = pendingPath(dataDir);
  let pending: PendingUpdate;
  try {
    pending = JSON.parse(readFileSync(file, "utf8")) as PendingUpdate;
  } catch {
    return;
  }
  if (pending.version !== version) return;
  // Commit the healthy boot before removing anything needed for rollback.
  rmSync(file);
  try {
    if (pending.kind === "code-volume") {
      const current = readCurrentLink(join(pending.codeDir, "current"));
      const releases = join(pending.codeDir, "releases");
      if (existsSync(releases)) {
        for (const name of readdirSync(releases)) {
          if (join("releases", name) !== current) {
            rmSync(join(releases, name), { recursive: true, force: true });
          }
        }
      }
    } else if (pending.kind === "app-dir") {
      rmSync(pending.backupDir, { recursive: true, force: true });
      rmSync(pending.stageDir, { recursive: true, force: true });
    }
    rmSync(join(dataDir, "update", "last-result.json"), { force: true });
  } catch (err) {
    log.warn("[update] cleanup failed after successful boot", err);
  }
  log.info(`[update] running ${version}`);
}
