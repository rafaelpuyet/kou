// One kou per data folder: two daemons polling the same channels lose messages.
// SQLite holds the lock through the operating system, so it is released even when the process
// is killed: nothing has to decide whether a leftover file still has an owner.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LOCK_FILE = "instance.lock";

/** Takes the data folder for this process and returns the release. Throws when another process holds it. */
export function acquireInstanceLock(dataDir: string): () => void {
  const db = new DatabaseSync(join(dataDir, LOCK_FILE));
  try {
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    if ((err as { errcode?: number }).errcode !== 5) throw err;
    throw new Error("another kou is already running on this data folder; stop it before starting this one");
  }
  const release = (): void => {
    if (db.isOpen) db.close();
  };
  // Also keeps the connection referenced: a collected one would drop the lock.
  process.once("exit", release);
  return release;
}
