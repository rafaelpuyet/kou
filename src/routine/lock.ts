// Cross-process tick lock: one tick at a time; a lock older than `staleMs` is
// considered abandoned and reclaimed.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export function tickLockFile(dataDir: string): string {
  // Persisted path kept at "cron" so a lock from a running pre-rename daemon is respected.
  return join(resolve(dataDir), "cron", ".tick.lock");
}

/** Release fn, or null when another process holds the lock. */
export async function acquireTickLock(
  dataDir: string,
  staleMs: number,
): Promise<null | (() => Promise<void>)> {
  const path = tickLockFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Token (pid + uuid), not the bare pid: a lock stolen by another process must not be
      // deleted by the previous holder, or a third ticker runs the same jobs concurrently.
      const token = `${process.pid}-${randomUUID()}`;
      const fh = await open(path, "wx");
      await fh.writeFile(token, "utf-8");
      await fh.close();
      return async () => {
        const current = await readFile(path, "utf-8").catch(() => null);
        if (current !== null && current.trim() === token) await unlink(path).catch(() => undefined);
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const st = await stat(path).catch(() => null);
      if (st !== null && Date.now() - st.mtimeMs > staleMs) {
        await unlink(path).catch(() => undefined);
        continue;
      }
      return null;
    }
  }
  return null;
}
