// Supervisor for the kou daemon: starts the active server code, restarts it right away when an
// in-place update asks for it (exit code 75) and rolls back to the previous code if the updated
// server fails to boot.
import { spawn } from "node:child_process";
import { restoreDatabase } from "./restore-database.mjs";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const RESTART_CODE = 75;

function versionOf(root) {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version.split(".").map(Number);
  } catch {
    return [0, 0, 0];
  }
}

function isNewer(left, right) {
  const index = left.findIndex((part, at) => part !== right[at]);
  return index !== -1 && left[index] > right[index];
}

/** Entry file to run: the code volume's release, unless the folder's own source is newer. */
export function resolveEntry(appRoot, env = process.env) {
  const codeDir = (env.KOU_CODE_DIR ?? "").trim();
  if (codeDir !== "" && resolve(codeDir) !== resolve(appRoot)) {
    const current = join(resolve(codeDir), "current", "src", "index.ts");
    const release = join(resolve(codeDir), "current");
    if (existsSync(current) && !isNewer(versionOf(appRoot), versionOf(release))) return current;
  }
  return join(resolve(appRoot), "src", "index.ts");
}

function isInside(base, candidate) {
  if (typeof candidate !== "string" || candidate.trim() === "") return false;
  const resolvedBase = resolve(base);
  const resolved = resolve(candidate);
  return resolved === resolvedBase || resolved.startsWith(resolvedBase + sep);
}

/** Restores the previous code and schema; returns false when there was no pending update. */
export function rollbackPending(dataDir, interruptedOnly = false) {
  const updateDir = join(dataDir, "update");
  const pendingFile = join(updateDir, "pending.json");
  if (!existsSync(pendingFile)) return false;
  const pending = JSON.parse(readFileSync(pendingFile, "utf8"));
  if (pending.kind !== "code-volume" && pending.kind !== "app-dir") throw new Error("Invalid pending update");
  // A complete app swap removes the stage before requesting a restart.
  if (interruptedOnly && !pending.databaseBackup && (pending.kind !== "app-dir" || !existsSync(pending.stageDir))) return false;
  try {
    if (pending.databaseBackup !== undefined) restoreDatabase(dataDir, pending.databaseBackup);
    if (pending.kind === "code-volume") {
      if (!isInside(dataDir, pending.codeDir) && !isInside(dirname(resolve(dataDir)), pending.codeDir)) {
        throw new Error("pending codeDir is outside the expected roots");
      }
      const link = join(pending.codeDir, "current");
      if (pending.previous) {
        const tmp = join(pending.codeDir, `.current-rollback-${process.pid}`);
        rmSync(tmp, { force: true });
        symlinkSync(pending.previous, tmp, "dir");
        try {
          renameSync(tmp, link);
        } catch {
          // Windows cannot rename a symlink over an existing directory symlink.
          rmSync(link, { force: true });
          renameSync(tmp, link);
        }
      } else {
        rmSync(link, { force: true });
      }
      if (pending.releaseDir) rmSync(pending.releaseDir, { recursive: true, force: true });
    } else if (pending.kind === "app-dir") {
      for (const item of pending.items ?? []) {
        if (!isInside(pending.appRoot, item.target)) throw new Error("pending target is outside appRoot");
        if (item.hadBackup && !existsSync(item.backup)) continue;
        rmSync(item.target, { recursive: true, force: true });
        if (item.hadBackup) renameSync(item.backup, item.target);
      }
      if (pending.backupDir) rmSync(pending.backupDir, { recursive: true, force: true });
      if (pending.stageDir) rmSync(pending.stageDir, { recursive: true, force: true });
    }
    mkdirSync(updateDir, { recursive: true });
    writeFileSync(
      join(updateDir, "last-result.json"),
      JSON.stringify({
        version: pending.version,
        error: "The updated server did not start.",
        at: Date.now(),
      }),
    );
  } catch (err) {
    throw new Error("Update rollback failed. The recovery record was preserved.", { cause: err });
  }
  rmSync(pendingFile, { force: true });
  return true;
}

export function runSupervisor(env = process.env) {
  const appRoot = resolve(process.cwd());
  const dataDir = resolve(env.DATA_DIR ?? "data");
  const childEnv = { ...env, KOU_SERVER_UPDATE: env.KOU_SERVER_UPDATE ?? "1" };
  const pendingFile = join(dataDir, "update", "pending.json");
  let child = null;
  let stopping = false;

  function start() {
    rollbackPending(dataDir, true);
    const entry = resolveEntry(appRoot, childEnv);
    console.log(`[kou] serving ${entry}`);
    child = spawn(process.execPath, ["--import", "tsx", entry], {
      stdio: "inherit",
      env: childEnv,
    });
    child.on("exit", (code, signal) => {
      child = null;
      if (stopping) {
        process.exit(code ?? 0);
        return;
      }
      if (code === RESTART_CODE) {
        start();
        return;
      }
      if (code !== 0 && existsSync(pendingFile)) {
        console.error("[kou] the updated server did not start; rolling back");
        rollbackPending(dataDir);
        start();
        return;
      }
      process.exit(code ?? (signal ? 1 : 0));
    });
  }

  function forward(signal) {
    stopping = true;
    if (child !== null && !child.killed) child.kill(signal);
  }
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  start();
}

const self = fileURLToPath(import.meta.url);
const invokedDirectly =
  process.argv[1] !== undefined &&
  (process.platform === "win32"
    ? resolve(process.argv[1]).toLowerCase() === resolve(self).toLowerCase()
    : resolve(process.argv[1]) === resolve(self));
if (invokedDirectly) runSupervisor();
