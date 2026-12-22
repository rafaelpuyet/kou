import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import { isStoredCredential } from "./crypto.js";
import { vaultFile } from "./paths.js";
import type { StoredCredential } from "./types.js";

/** A missing file is an empty vault; unreadable, invalid JSON or an entry that fails validation
 * is a hard error. Both blind cases are silent data loss, because the next `saveVault` rewrites
 * the whole array: dropping a bad entry erases it, reading `[]` erases every credential. */
export async function loadVault(dataDir: string): Promise<StoredCredential[]> {
  const path = vaultFile(dataDir);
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
