import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import {
  PIN_MAGIC,
  PIN_RE,
  PIN_VERIFIER_AAD,
  PEPPER_BYTES,
  SALT_BYTES,
  derivePinKey,
  isEncryptedField,
  openRaw,
} from "./crypto.js";
import { lockoutFile, pepperFile, pinFile } from "./paths.js";
import { VaultError } from "./state.js";
import type { EncryptedField } from "./types.js";

const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_DELAYS_MS = [5_000, 30_000, 300_000, 1_800_000, 3_600_000] as const;

export interface PinRecord {
  version: 1;
  salt: string;
  verifier: EncryptedField;
}

export interface LoadedPin {
  record: PinRecord;
}


export interface LockoutState {
  failures: number;
  lockedUntil: number;
}
export async function loadPin(dataDir: string): Promise<LoadedPin | null> {
  const path = pinFile(dataDir);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`vault unreadable: ${path}`, { cause: err });
  }
  if (!info.isFile()) return null;
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err) {
    throw new Error(`vault unreadable: ${path}`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("vault corrupted: invalid PIN metadata");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("vault corrupted: invalid PIN metadata");
  }
  const o = parsed as Record<string, unknown>;
  if (o["version"] !== 1 || typeof o["salt"] !== "string" || !isEncryptedField(o["verifier"])) {
    throw new Error("vault corrupted: invalid PIN metadata");
  }
  return { record: { version: 1, salt: o["salt"], verifier: o["verifier"] } };
}

export async function writePin(dataDir: string, record: PinRecord): Promise<void> {
  const path = pinFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

export async function readPepper(dataDir: string): Promise<Buffer | null> {
  const path = pepperFile(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`vault unreadable: ${path}`, { cause: err });
  }
  const pepper = Buffer.from(raw.trim(), "base64");
  if (pepper.length !== PEPPER_BYTES) throw new Error("vault corrupted: invalid pepper");
  return pepper;
}

export async function writePepper(dataDir: string, pepper: Buffer): Promise<void> {
  const path = pepperFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${pepper.toString("base64")}\n`, 0o600);
}
function parseLockout(raw: string): LockoutState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("vault corrupted: invalid lockout state");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("vault corrupted: invalid lockout state");
  }
  const o = parsed as Record<string, unknown>;
  const failures = o["failures"];
  const lockedUntil = o["lockedUntil"];
  if (
    typeof failures !== "number" ||
    !Number.isSafeInteger(failures) ||
    failures < 0 ||
    typeof lockedUntil !== "number" ||
    !Number.isFinite(lockedUntil) ||
    lockedUntil < 0
  ) {
    throw new Error("vault corrupted: invalid lockout state");
  }
  return { failures, lockedUntil };
}

export async function readLockout(dataDir: string): Promise<LockoutState> {
  const path = lockoutFile(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { failures: 0, lockedUntil: 0 };
    throw new Error(`vault unreadable: ${path}`, { cause: err });
  }
  return parseLockout(raw);
}

export async function writeLockout(dataDir: string, state: LockoutState): Promise<void> {
  const path = lockoutFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(state)}\n`, 0o600);
}

function lockoutDelayMs(failures: number): number {
  if (failures < LOCKOUT_THRESHOLD) return 0;
  const index = Math.min(failures - LOCKOUT_THRESHOLD, LOCKOUT_DELAYS_MS.length - 1);
  return LOCKOUT_DELAYS_MS[index] ?? LOCKOUT_DELAYS_MS[LOCKOUT_DELAYS_MS.length - 1];
}

function lockedOutError(until: number, now: number): VaultError {
  const seconds = Math.max(1, Math.ceil((until - now) / 1_000));
  return new VaultError(429, "locked_out", `too many attempts; try again in ${seconds}s`, seconds, until);
}

export function assertPinFormat(pin: unknown): asserts pin is string {
  if (typeof pin !== "string" || !PIN_RE.test(pin)) {
    throw new VaultError(400, "invalid_pin_format", "PIN must be exactly 6 digits");
  }
}
export interface VerifiedPin {
  key: Buffer;
}

/** Runs the PIN verification under the lockout lock, persisting failures and delays. */
export async function verifyPinLocked(dataDir: string, pin: string, now: number): Promise<VerifiedPin> {
  const loaded = await loadPin(dataDir);
  if (loaded === null) throw new VaultError(409, "pin_not_set", "no PIN is set; create one in Settings");
  const lockout = await readLockout(dataDir);
  if (lockout.lockedUntil > now) throw lockedOutError(lockout.lockedUntil, now);
  const pepper = await readPepper(dataDir);
  if (pepper === null) throw new VaultError(500, "vault_corrupt", "vault is missing its key material");
  const salt = Buffer.from(loaded.record.salt, "base64");
  if (salt.length !== SALT_BYTES) throw new VaultError(500, "vault_corrupt", "vault PIN metadata is invalid");
  const key = await derivePinKey(pin, salt, pepper);
  let valid = false;
  try {
    valid = openRaw(key, loaded.record.verifier, PIN_VERIFIER_AAD) === PIN_MAGIC;
  } catch {
    valid = false;
  }
  if (!valid) {
    const failures = lockout.failures + 1;
    const delay = lockoutDelayMs(failures);
    const lockedUntil = delay > 0 ? now + delay : 0;
    await writeLockout(dataDir, { failures, lockedUntil });
    if (delay > 0) throw lockedOutError(lockedUntil, now);
    throw new VaultError(403, "wrong_pin", "wrong PIN");
  }
  return { key };
}
