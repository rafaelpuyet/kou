import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { withPathLock, writeFileAtomic } from "../atomic.js";
import { extractBaseDomain, openAuto, openCredential, sealAuto, sealCredential, vaultKey, vaultKeyConfigured } from "./crypto.js";
import { loadVault, saveVault } from "./file.js";
import { loadPin } from "./lockout.js";
import { autoKeyFile, pinFile, vaultFile } from "./paths.js";
import { takePinEntry, VaultError, unlockedKey } from "./state.js";
import type { AutoUse, Credential, NewCredential, StoredCredential } from "./types.js";

export type { Credential, EncryptedField, NewCredential, StoredCredential } from "./types.js";
export { VaultError } from "./state.js";
export type { VaultStatus } from "./state.js";
export { decryptField, encryptField, extractBaseDomain, vaultKey, vaultKeyConfigured } from "./crypto.js";
export { vaultFile, pinFile, pepperFile, lockoutFile } from "./paths.js";
export { loadVault, saveVault } from "./file.js";
export { lockVault } from "./state.js";
export { createPin, changePin, unlockVault, vaultStatus } from "./pin.js";

export type VaultAccess =
  | { state: "unlocked" | "legacy"; message?: undefined }
  | { state: "locked" | "unconfigured"; message: string };

/** Tells whether the vault can be used right now without throwing. */
export async function vaultAccess(dataDir: string): Promise<VaultAccess> {
  const pin = await loadPin(dataDir);
  if (pin !== null) {
    return unlockedKey(dataDir) !== undefined
      ? { state: "unlocked" }
      : { state: "locked", message: "vault is locked — unlock it in Settings" };
  }
  return vaultKeyConfigured()
    ? { state: "legacy" }
    : { state: "unconfigured", message: "vault locked — set a PIN in Settings" };
}

/** Every fill asks for the PIN, also while the vault is open; only a legacy vault has none to ask for. */
export function fillAsksPin(dataDir: string): boolean {
  return existsSync(pinFile(dataDir)) || !vaultKeyConfigured();
}

/** Throws unless the person entered the PIN after that moment, and uses that entry up. */
export async function requirePinSince(dataDir: string, since: number): Promise<void> {
  await requireVaultUnlocked(dataDir);
  if (existsSync(pinFile(dataDir)) && !takePinEntry(dataDir, since)) {
    throw new VaultError(423, "vault_locked", "enter the PIN to approve");
  }
}

/** Throws the user-facing 423 error when the vault cannot be used right now. */
export async function requireVaultUnlocked(dataDir: string): Promise<void> {
  const access = await vaultAccess(dataDir);
  if (access.state === "locked") throw new VaultError(423, "vault_locked", access.message);
  if (access.state === "unconfigured") throw new VaultError(423, "vault_pin_not_set", access.message);
}

/** Null when the vault is usable; otherwise the clear message for chat/tool/API errors. */
export async function vaultLockedMessage(dataDir: string): Promise<string | null> {
  const access = await vaultAccess(dataDir);
  return access.message ?? null;
}

async function resolveKey(dataDir: string): Promise<{ key: Buffer; legacy: boolean }> {
  const pin = await loadPin(dataDir);
  if (pin !== null) {
    const key = unlockedKey(dataDir);
    if (key === undefined) {
      throw new VaultError(423, "vault_locked", "vault is locked — unlock it in Settings");
    }
    return { key, legacy: false };
  }
  return { key: vaultKey(), legacy: true };
}

/** Returns only the non-sensitive identity: the caller (and any trace) can confirm the save
 * without ever holding plaintext. */
export async function addCredential(
  dataDir: string,
  credential: NewCredential,
): Promise<{ id: string; title: string; type: string }> {
  const id = randomUUID();
  const full = { ...credential, id } as Credential;
  // Serialized read-modify-write: two concurrent saves must not clobber each other.
  return withPathLock(vaultFile(dataDir), async () => {
    const { key } = await resolveKey(dataDir);
    const all = await loadVault(dataDir);
    all.push(sealCredential(full, key));
    await saveVault(dataDir, all);
    return { id, title: credential.title, type: credential.type };
  });
}

/** Null when nothing is used without asking on this computer yet. */
async function readAutoKey(dataDir: string): Promise<Buffer | null> {
  const raw = await readFile(autoKeyFile(dataDir), "utf-8").catch(() => "");
  return /^[0-9a-f]{64}$/.test(raw.trim()) ? Buffer.from(raw.trim(), "hex") : null;
}

/** With the PIN every credential opens; without it, only what the person lets Kou use without asking. */
async function openAny(dataDir: string, stored: StoredCredential): Promise<Credential> {
  const autoKey = await readAutoKey(dataDir);
  const alone = autoKey === null ? null : openAuto(stored, autoKey);
  if (alone !== null) return alone;
  const { key, legacy } = await resolveKey(dataDir);
  return openCredential(stored, key, legacy);
}

/** Changes how one credential is used without asking; false when it is not there or `change` gives it up. */
export async function changeAuto(dataDir: string, id: string, change: (credential: Credential) => AutoUse | null | undefined): Promise<boolean> {
  return withPathLock(vaultFile(dataDir), async () => {
    const all = await loadVault(dataDir);
    const index = all.findIndex((item) => item.id === id);
    const stored = all[index];
    if (stored === undefined) return false;
    const credential = await openAny(dataDir, stored);
    const auto = change(credential);
    if (auto === undefined) return false;
    const { auto: _old, ...rest } = stored;
    if (auto === null) all[index] = rest as StoredCredential;
    else {
      let key = await readAutoKey(dataDir);
      if (key === null) {
        key = randomBytes(32);
        await writeFileAtomic(autoKeyFile(dataDir), `${key.toString("hex")}\n`, 0o600);
      }
      all[index] = { ...rest, auto: sealAuto({ ...credential, auto }, key) } as StoredCredential;
    }
    await saveVault(dataDir, all);
    return true;
  });
}

/** Replaces what one credential holds and keeps its rule; false when it is not there. */
export async function updateCredential(dataDir: string, id: string, change: (credential: Credential) => NewCredential): Promise<boolean> {
  return withPathLock(vaultFile(dataDir), async () => {
    const { key } = await resolveKey(dataDir);
    const all = await loadVault(dataDir);
    const index = all.findIndex((item) => item.id === id);
    const stored = all[index];
    if (stored === undefined) return false;
    const credential = await openAny(dataDir, stored);
    const next = { ...credential, ...change(credential) } as Credential;
    const autoKey = next.auto === undefined ? null : await readAutoKey(dataDir);
    all[index] = { ...sealCredential(next, key), ...(autoKey === null ? {} : { auto: sealAuto(next, autoKey) }) } as StoredCredential;
    await saveVault(dataDir, all);
    return true;
  });
}

/** Whether Kou may use it with the vault locked. */
export async function opensAlone(dataDir: string, stored: StoredCredential): Promise<boolean> {
  const key = await readAutoKey(dataDir);
  return key !== null && openAuto(stored, key) !== null;
}

/** Every credential open, for the person's own screens. */
export async function openVault(dataDir: string): Promise<Credential[]> {
  await resolveKey(dataDir);
  return Promise.all((await loadVault(dataDir)).map((item) => openAny(dataDir, item)));
}

/** False only when the id was not in the vault; a vault that cannot be read throws (a read
 * failure is not an empty vault) rather than reporting a miss. */
export async function removeCredential(dataDir: string, id: string): Promise<boolean> {
  const target = id.trim();
  return withPathLock(vaultFile(dataDir), async () => {
    await resolveKey(dataDir);
    const all = await loadVault(dataDir);
    const kept = all.filter((c) => c.id !== target);
    if (kept.length === all.length) return false;
    await saveVault(dataDir, kept);
    return true;
  });
}

/** Ids of the logins saved for this site, which is all the caller learns about their domains. */
export async function loginsForSite(dataDir: string, site: string): Promise<Set<string>> {
  if (site === "") return new Set();
  const { key, legacy } = await resolveKey(dataDir);
  const stored = await loadVault(dataDir);
  return new Set(stored.flatMap((item) => {
    if (item.type !== "login") return [];
    const { domain = "" } = openCredential(item, key, legacy);
    return extractBaseDomain(domain) === site ? [item.id] : [];
  }));
}

/** Decrypts one credential. Only the injection path calls this. */
export async function getCredential(dataDir: string, id: string): Promise<Credential | null> {
  const target = id.trim();
  return withPathLock(vaultFile(dataDir), async () => {
    const stored = (await loadVault(dataDir)).find((c) => c.id === target);
    return stored === undefined ? null : openAny(dataDir, stored);
  });
}
