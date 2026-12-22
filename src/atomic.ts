// Atomic file replace: write a sibling temp file, then rename it over the
// target. A crash, ENOSPC or power loss mid-write therefore never truncates the
// previous contents. Shared by every user-data store (journal, vault, routine
// state/jobs, todos, skills ledger) — it used to be
// copy-pasted seven times.
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Windows can hold the target open for a moment after another process has read
// or written it, so replacing it fails with EPERM/EACCES/EBUSY even though the
// temp file is complete. A short bounded wait turns that transient collision
// into a successful replace instead of a lost write.
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 12;
const RENAME_FIRST_DELAY_MS = 5;
const RENAME_MAX_DELAY_MS = 50;

function retryableRenameError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && RENAME_RETRY_CODES.has(code);
}

function retryDelayMs(attempt: number): number {
  return Math.min(RENAME_FIRST_DELAY_MS * 2 ** (attempt - 1), RENAME_MAX_DELAY_MS);
}

async function renameWithRetry(tmp: string, path: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(tmp, path);
      return;
    } catch (err) {
      if (!retryableRenameError(err) || attempt >= RENAME_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
    }
  }
}

function renameWithRetrySync(tmp: string, path: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      if (!retryableRenameError(err) || attempt >= RENAME_ATTEMPTS) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs(attempt));
    }
  }
}

function tmpPathFor(path: string): string {
  return `${path}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
}

// A single-file bind mount (for example kou.config.json in Docker) cannot be replaced by rename.
function canWriteThrough(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EBUSY" || code === "EXDEV";
}

/** Atomically replace `path` with `data` (UTF-8). `mode` applies to the final file on POSIX. */
export async function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  const tmp = tmpPathFor(path);
  try {
    await writeFile(tmp, data, { encoding: "utf-8", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) await chmod(tmp, mode).catch(() => {});
    try {
      await renameWithRetry(tmp, path);
    } catch (err) {
      if (!canWriteThrough(err)) throw err;
      await writeFile(path, data, { encoding: "utf-8", ...(mode !== undefined ? { mode } : {}) });
      if (mode !== undefined) await chmod(path, mode).catch(() => {});
      await unlink(tmp).catch(() => {});
    }
  } catch (err) {
    // Drop the partial temp file; leaving it behind turns a crash loop into
    // `.tmp` litter next to user data.
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Synchronous variant, for callers that cannot await (e.g. a sync flush). */
export function writeFileAtomicSync(path: string, data: string, mode?: number): void {
  const tmp = tmpPathFor(path);
  try {
    writeFileSync(tmp, data, { encoding: "utf-8", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) {
      try {
        chmodSync(tmp, mode);
      } catch {
        // Windows ignores POSIX modes.
      }
    }
    try {
      renameWithRetrySync(tmp, path);
    } catch (err) {
      if (!canWriteThrough(err)) throw err;
      writeFileSync(path, data, { encoding: "utf-8", ...(mode !== undefined ? { mode } : {}) });
      if (mode !== undefined) {
        try {
          chmodSync(path, mode);
        } catch {
          // Windows ignores POSIX modes.
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone or never created
    }
    throw err;
  }
}

// One queue per resolved path. Atomic writes stop a truncated file; this stops
// two read-modify-write cycles from loading the same previous contents and the
// second overwriting the first's change.
const pathQueues = new Map<string, Promise<unknown>>();

/** Serializes async read-modify-write cycles on the same state file. Callers
 * touching the same file must share the path (resolved), so a store and the
 * tool that drives it queue behind each other. Windows and macOS resolve
 * `user.md` and `USER.md` to the same file, so the key folds case there; Linux
 * keeps them apart, and folding would serialize two unrelated files. */
export function withPathLock<T>(
  path: string,
  fn: () => Promise<T> | T,
  platform: string = process.platform,
): Promise<T> {
  const resolved = resolve(path);
  const key =
    platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const next = previous.then(() => fn());
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  pathQueues.set(key, settled);
  void settled.then(() => {
    if (pathQueues.get(key) === settled) pathQueues.delete(key);
  });
  return next;
}
