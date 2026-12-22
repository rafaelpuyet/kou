import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { writeFileAtomic, withPathLock } from "../atomic.js";
import {
  PIN_MAGIC,
  PIN_VERIFIER_AAD,
  PEPPER_BYTES,
  SALT_BYTES,
  derivePinKey,
  openCredential,
  sealCredential,
  sealRaw,
  vaultKey,
  vaultKeyConfigured,
} from "./crypto.js";
import { loadVault, recoverVaultBackup, saveVault } from "./file.js";
import {
  assertPinFormat,
  loadPin,
  readLockout,
  readPepper,
  verifyPinLocked,
  writeLockout,
  writePin,
  writePepper,
  type PinRecord,
} from "./lockout.js";
import { backupFile, lockoutFile, pepperFile, pinFile, vaultFile } from "./paths.js";
import { VaultError, setUnlockedKey, unlockedKey, type VaultStatus } from "./state.js";
import type { Credential } from "./types.js";

export async function vaultStatus(dataDir: string, now = Date.now()): Promise<VaultStatus> {
  const pin = await loadPin(dataDir);
  const hasPin = pin !== null;
  const unlocked = hasPin ? unlockedKey(dataDir) !== undefined : vaultKeyConfigured();
  let until: number | null = null;
  try {
    const lockout = await readLockout(dataDir);
    if (lockout.lockedUntil > now) until = lockout.lockedUntil;
  } catch {
    until = null;
  }
  return {
    hasPin,
    unlocked,
    locked: hasPin && !unlocked,
    legacy: !hasPin && vaultKeyConfigured(),
    lockoutUntil: until,
    retryAfterSeconds: until === null ? 0 : Math.max(1, Math.ceil((until - now) / 1_000)),
  };
}

export async function unlockVault(dataDir: string, pin: string, now = Date.now()): Promise<VaultStatus> {
  assertPinFormat(pin);
  return withPathLock(lockoutFile(dataDir), async () => {
    const verified = await verifyPinLocked(dataDir, pin, now);
    await withPathLock(vaultFile(dataDir), () => recoverVaultBackup(dataDir, verified.key, false));
    await writeLockout(dataDir, { failures: 0, lockedUntil: 0 });
    setUnlockedKey(dataDir, verified.key);
    return vaultStatus(dataDir, now);
  });
}

export async function createPin(dataDir: string, pin: string): Promise<VaultStatus> {
  assertPinFormat(pin);
  // The vault lock is held until the new key is in use: a credential saved meanwhile would be lost.
  return withPathLock(pinFile(dataDir), () => withPathLock(vaultFile(dataDir), async () => {
    const existingPin = await loadPin(dataDir);
    if (existingPin !== null) {
      throw new VaultError(409, "pin_already_set", "a PIN is already set; change it instead");
    }
    const path = vaultFile(dataDir);
    if (vaultKeyConfigured()) await recoverVaultBackup(dataDir, vaultKey(), true);
    let legacyRaw: string | null = null;
    try {
      legacyRaw = await readFile(path, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`vault unreadable: ${path}`, { cause: err });
      }
    }
    let plain: Credential[] = [];
    if (legacyRaw !== null) {
      const stored = await loadVault(dataDir);
      if (stored.length > 0) {
        let legacyKey: Buffer;
        try {
          legacyKey = vaultKey();
        } catch {
          throw new VaultError(
            409,
            "legacy_key_required",
            "the existing vault needs KOU_VAULT_KEY to migrate it to a PIN",
          );
        }
        try {
          plain = stored.map((item) => openCredential(item, legacyKey, true));
        } catch {
          throw new VaultError(
            409,
            "legacy_key_invalid",
            "the existing vault could not be decrypted with KOU_VAULT_KEY",
          );
        }
      }
    }

    let pepper = await readPepper(dataDir);
    let pepperCreated = false;
    if (pepper === null) {
      pepper = randomBytes(PEPPER_BYTES);
      await writePepper(dataDir, pepper);
      pepperCreated = true;
    }
    const salt = randomBytes(SALT_BYTES);
    const key = await derivePinKey(pin, salt, pepper);
    const record: PinRecord = {
      version: 1,
      salt: salt.toString("base64"),
      verifier: sealRaw(key, PIN_MAGIC, PIN_VERIFIER_AAD),
    };
    const backup = backupFile(dataDir);
    let backupWritten = false;
    let credentialsWritten = false;
    let pinWritten = false;
    try {
      if (legacyRaw !== null) {
        await writeFileAtomic(backup, legacyRaw, 0o600);
        backupWritten = true;
      }
      if (legacyRaw !== null) {
        await saveVault(dataDir, plain.map((item) => sealCredential(item, key)));
        credentialsWritten = true;
      }
      await writePin(dataDir, record);
      pinWritten = true;
    } catch (err) {
      if (pinWritten) await rm(pinFile(dataDir), { force: true }).catch(() => undefined);
      if (credentialsWritten) {
        if (backupWritten) {
          const restored = await readFile(backup, "utf-8").catch(() => legacyRaw ?? "[]\n");
          await writeFileAtomic(path, restored, 0o600).catch(() => undefined);
        } else if (legacyRaw === null) {
          await rm(path, { force: true }).catch(() => undefined);
        }
      }
      if (backupWritten) await rm(backup, { force: true }).catch(() => undefined);
      if (pepperCreated) await rm(pepperFile(dataDir), { force: true }).catch(() => undefined);
      throw err;
    }
    if (backupWritten) await rm(backup, { force: true }).catch(() => undefined);
    await writeLockout(dataDir, { failures: 0, lockedUntil: 0 });
    setUnlockedKey(dataDir, key);
    return vaultStatus(dataDir);
  }));
}

export async function changePin(
  dataDir: string,
  currentPin: string,
  newPin: string,
  now = Date.now(),
): Promise<VaultStatus> {
  assertPinFormat(currentPin);
  assertPinFormat(newPin);
  return withPathLock(lockoutFile(dataDir), () =>
    withPathLock(pinFile(dataDir), () => withPathLock(vaultFile(dataDir), async () => {
      const verified = await verifyPinLocked(dataDir, currentPin, now);
      await recoverVaultBackup(dataDir, verified.key, false);
      const loaded = await loadPin(dataDir);
      if (loaded === null) throw new VaultError(409, "pin_not_set", "no PIN is set; create one in Settings");
      const pepper = await readPepper(dataDir);
      if (pepper === null) throw new VaultError(500, "vault_corrupt", "vault is missing its key material");
      const stored = await loadVault(dataDir);
      const plain = stored.map((item) => openCredential(item, verified.key, false));
      const salt = randomBytes(SALT_BYTES);
      const newKey = await derivePinKey(newPin, salt, pepper);
      const record: PinRecord = {
        version: 1,
        salt: salt.toString("base64"),
        verifier: sealRaw(newKey, PIN_MAGIC, PIN_VERIFIER_AAD),
      };
      const path = vaultFile(dataDir);
      let originalRaw: string | null = null;
      try {
        originalRaw = await readFile(path, "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(`vault unreadable: ${path}`, { cause: err });
        }
      }
      const backup = backupFile(dataDir);
      let backupWritten = false;
      let credentialsWritten = false;
      try {
        if (originalRaw !== null) {
          await writeFileAtomic(backup, originalRaw, 0o600);
          backupWritten = true;
          await saveVault(dataDir, plain.map((item) => sealCredential(item, newKey)));
          credentialsWritten = true;
        } else if (plain.length > 0) {
          await saveVault(dataDir, plain.map((item) => sealCredential(item, newKey)));
          credentialsWritten = true;
        }
        await writePin(dataDir, record);
      } catch (err) {
        if (credentialsWritten) {
          if (backupWritten) {
            const restored = await readFile(backup, "utf-8").catch(() => originalRaw ?? "");
            if (restored !== "") await writeFileAtomic(path, restored, 0o600).catch(() => undefined);
          } else {
            await rm(path, { force: true }).catch(() => undefined);
          }
        }
        if (backupWritten) await rm(backup, { force: true }).catch(() => undefined);
        throw err;
      }
      if (backupWritten) await rm(backup, { force: true }).catch(() => undefined);
      await writeLockout(dataDir, { failures: 0, lockedUntil: 0 });
      setUnlockedKey(dataDir, newKey);
      return vaultStatus(dataDir);
    })),
  );
}
