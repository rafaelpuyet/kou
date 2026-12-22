import { createHash } from "node:crypto";

/** Hash of the locked dependencies. The product version is left out: a release that only bumps it needs no reinstall. */
export function lockHash(content: string): string {
  let normalized = content;
  try {
    const lock = JSON.parse(content) as { version?: string; packages?: Record<string, { version?: string }> };
    delete lock.version;
    if (lock.packages?.[""] !== undefined) delete lock.packages[""].version;
    normalized = JSON.stringify(lock);
  } catch {
    // Not a readable lock file: compare it as is.
  }
  return createHash("sha256").update(normalized).digest("hex");
}
