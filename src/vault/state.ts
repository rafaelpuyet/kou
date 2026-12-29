import { resolve } from "node:path";

/** A user-facing vault outcome with a stable HTTP status/code for the gateway routes. */
export class VaultError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly lockoutUntil?: number,
  ) {
    super(message);
    this.name = "VaultError";
  }
}

export interface VaultStatus {
  hasPin: boolean;
  /** True when the vault can be read right now (PIN unlocked in memory, or legacy key set). */
  unlocked: boolean;
  /** True when a PIN exists but this process has not unlocked it yet. */
  locked: boolean;
  /** True when no PIN exists yet but KOU_VAULT_KEY still opens the legacy vault. */
  legacy: boolean;
  lockoutUntil: number | null;
  retryAfterSeconds: number;
}
const unlockedKeys = new Map<string, { key: Buffer; at: number }>();

function dirKey(dataDir: string): string {
  const resolved = resolve(dataDir);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}
export function unlockedKey(dataDir: string): Buffer | undefined {
  return unlockedKeys.get(dirKey(dataDir))?.key;
}

/** Whether the person has entered the PIN since that moment. Each entry serves once. */
export function takePinEntry(dataDir: string, since: number): boolean {
  const entry = unlockedKeys.get(dirKey(dataDir));
  if (entry === undefined || entry.at <= since) return false;
  entry.at = 0;
  return true;
}

export function setUnlockedKey(dataDir: string, key: Buffer): void {
  unlockedKeys.set(dirKey(dataDir), { key, at: Date.now() });
}

/** Clears the in-memory PIN key: the next vault operation requires unlocking again. */
export function lockVault(dataDir: string): void {
  unlockedKeys.delete(dirKey(dataDir));
}
