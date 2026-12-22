import { randomUUID } from "node:crypto";
import { constants, copyFileSync, lstatSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Called only while the child is stopped. Keep the snapshot intact for interrupted rollbacks.
export function restoreDatabase(dataDir, name) {
  const match = typeof name === "string" && /^kou-v(\d+)-[\dTZ-]+\.db$/.exec(name);
  if (!match) throw new Error("Invalid database snapshot name");
  const dir = join(dataDir, "backups");
  const source = join(dir, name);
  const info = lstatSync(source);
  if (!lstatSync(dir).isDirectory() || !info.isFile() || !info.size) throw new Error("Invalid database snapshot");
  const target = join(dataDir, "kou.db");
  const temp = target + ".restore-" + randomUUID();
  try {
    copyFileSync(source, temp, constants.COPYFILE_EXCL);
    const db = new DatabaseSync(temp, { readOnly: true });
    try {
      if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok" ||
          db.prepare("PRAGMA user_version").get().user_version !== Number(match[1])) {
        throw new Error("Damaged database snapshot");
      }
    } finally {
      db.close();
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(target + suffix, { force: true });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}
