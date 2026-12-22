// One kou per data folder: two daemons polling the same channels lose messages.
// The lock is a pid file created exclusively; a lock whose process is gone is taken over.
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCK_FILE = "kou.lock";

export class InstanceLockedError extends Error {
  constructor(
    message: string,
    readonly pid: number,
  readonly startTicks?: number,
  ) {
    super(message);
    this.name = "InstanceLockedError";
  }
}

interface LockInfo {
  pid: number;
  startTicks?: number;
  startedAt: string;
}

function readLock(path: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<LockInfo>;
    return typeof parsed.pid === "number"
      ? {
          pid: parsed.pid,
          ...(typeof parsed.startTicks === "number" ? { startTicks: parsed.startTicks } : {}),
          startedAt: String(parsed.startedAt ?? ""),
        }
      : null;
  } catch {
    // Unreadable or half-written: it cannot name a live process, so it is stale.
    return null;
  }
}

function isKouProcess(pid: number): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return cmdline !== "" && /node|kou/i.test(cmdline);
  } catch {
    // No /proc (Windows/macOS) or the process vanished: the kill check decides.
    return true;
  }
}

/** Process start time, in kernel ticks: tells apart two lives of the same pid. */
function processStartTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(tail[19]);
    return Number.isFinite(ticks) ? ticks : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number, expectedTicks?: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // Inside a container the pid is recycled: if that number is now Chromium,
    // the lock is stale and the kou process no longer exists.
    if (!isKouProcess(pid)) return false;
    if (expectedTicks !== undefined) {
      const current = processStartTicks(pid);
      if (current !== undefined && current !== expectedTicks) return false;
    }
    return true;
  } catch (err) {
    // EPERM means the process exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function claim(path: string, info: LockInfo): boolean {
  try {
    writeFileSync(path, JSON.stringify(info), { encoding: "utf-8", flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * Takes the data folder for this process and returns the release.
 * Throws `InstanceLockedError` when another live process holds it.
 */
export function acquireInstanceLock(dataDir: string): () => void {
  const path = join(dataDir, LOCK_FILE);
  const info: LockInfo = {
    pid: process.pid,
    startTicks: processStartTicks(process.pid),
    startedAt: new Date().toISOString(),
  };
  if (!claim(path, info)) {
    const holder = readLock(path);
    if (holder !== null && pidAlive(holder.pid, holder.startTicks)) {
      throw new InstanceLockedError(
        `another kou is already running on this data folder (pid ${holder.pid}); stop it before starting this one`,
        holder.pid,
      );
    }
    // Stale (the owner exited without releasing): take it once, and if that
    // fails someone else won the race and is alive.
    try {
      unlinkSync(path);
    } catch {
      // already gone: the retry below decides
    }
    if (!claim(path, info)) {
      const other = readLock(path);
      throw new InstanceLockedError(
        `could not take the data folder lock${other === null ? "" : ` (pid ${other.pid})`}`,
        other?.pid ?? 0,
      );
    }
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const held = readLock(path);
    // Only remove our own lock: a takeover by a newer process must survive us.
    if (held === null || held.pid === process.pid) {
      try {
        unlinkSync(path);
      } catch {
        // nothing to clean
      }
    }
  };
  process.once("exit", release);
  return release;
}
