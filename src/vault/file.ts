import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import { log } from "../logger.js";
import { isStoredCredential, openCredential } from "./crypto.js";
import { backupFile, vaultFile } from "./paths.js";
import type { StoredCredential } from "./types.js";

/** A missing file is an empty vault; unreadable, invalid JSON or an entry that fails validation
 * is a hard error. Both blind cases are silent data loss, because the next `saveVault` rewrites
 * the whole array: dropping a bad entry erases it, reading `[]` erases every credential. */
export async function loadVault(dataDir: string, path = vaultFile(dataDir)): Promise<StoredCredential[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`vault unreadable: ${path}`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("vault corrupted: invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("vault corrupted: expected an array");
  const out: StoredCredential[] = [];
  const invalid: number[] = [];
  parsed.forEach((item, i) => {
    if (isStoredCredential(item)) out.push(item);
    else invalid.push(i);
  });
  if (invalid.length > 0) {
    throw new Error(
      `vault corrupted: ${invalid.length} invalid credential entr${invalid.length === 1 ? "y" : "ies"} at index ${invalid.join(", ")}`,
    );
  }
  return out;
}

export async function saveVault(dataDir: string, credentials: StoredCredential[]): Promise<void> {
  const path = vaultFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  // Atomic replace: a crash mid-write must not truncate the vault.
  await writeFileAtomic(path, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
}

/** A crash while the PIN was being set leaves the credentials sealed with a key nobody holds and
 * the previous ones in the backup. Puts the backup back only when `key` opens all of it and none
 * of the current file; drops it when the current file opens. Call it holding the vault lock. */
export async function recoverVaultBackup(dataDir: string, key: Buffer, legacy: boolean): Promise<void> {
  const backup = backupFile(dataDir);
  if (!existsSync(backup)) return;
  const opens = (item: StoredCredential): boolean => {
    try {
      openCredential(item, key, legacy);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const current = await loadVault(dataDir);
    if (current.length > 0 && current.every(opens)) {
      await rm(backup, { force: true });
      return;
    }
    const previous = await loadVault(dataDir, backup);
    const emptied = current.length === 0 && existsSync(vaultFile(dataDir));
    if (emptied || current.some(opens) || previous.length === 0 || !previous.every(opens)) return;
    await saveVault(dataDir, previous);
    await rm(backup, { force: true });
    log.warn("[vault] an interrupted PIN change was undone from its backup");
  } catch (err) {
    log.warn(`[vault] backup not recovered: ${err instanceof Error ? err.message : String(err)}`);
  }
}
