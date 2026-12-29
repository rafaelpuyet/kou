import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { parse } from "tldts";
import { processEnv } from "../env.js";
import type { Credential, EncryptedField, StoredCredential } from "./types.js";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
export const PIN_RE = /^\d{6}$/;
export const PIN_MAGIC = "kou-vault-pin-v1";
export const PIN_VERIFIER_AAD = "vault:pin-verifier";
export const PEPPER_BYTES = 32;
export const SALT_BYTES = 16;
// High-cost scrypt: 128 * N * r = 128 MiB, maxmem leaves room for the algorithm's overhead.
const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
/** Read on every call (never cached), so rotating the env var takes effect without a restart. */
export function vaultKey(env: NodeJS.ProcessEnv = processEnv()): Buffer {
  const raw = (env["KOU_VAULT_KEY"] ?? "").trim();
  if (raw === "") throw new Error("vault key not configured");
  if (!KEY_HEX_RE.test(raw)) throw new Error("vault key must be 64 hex chars (32 bytes)");
  return Buffer.from(raw, "hex");
}

/** Checks that the key is configured with the expected format, without touching the store. */
export function vaultKeyConfigured(env: NodeJS.ProcessEnv = processEnv()): boolean {
  return KEY_HEX_RE.test((env["KOU_VAULT_KEY"] ?? "").trim());
}

export function sealRaw(key: Buffer, plain: string, aad?: string): EncryptedField {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const sealed = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]);
  return { iv: iv.toString("hex"), data: Buffer.concat([sealed, cipher.getAuthTag()]).toString("hex") };
}

export function openRaw(key: Buffer, field: EncryptedField, aad?: string): string {
  const blob = Buffer.from(field.data, "hex");
  const iv = Buffer.from(field.iv, "hex");
  // Only the truncated case (fewer bytes than the tag) is rejected, which would surface as
  // Node's "Invalid authentication tag length". Exactly TAG_BYTES is a valid sealing of an empty
  // string, so it must pass.
  if (blob.length < TAG_BYTES) throw new Error("vault corrupted: credential entry is truncated");
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(blob.subarray(blob.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(blob.subarray(0, blob.length - TAG_BYTES)),
    decipher.final(),
  ]).toString("utf-8");
}

/** Legacy raw sealing helper (KOU_VAULT_KEY, no AAD). Kept for compatibility tests/tools. */
export function encryptField(plain: string): EncryptedField {
  return sealRaw(vaultKey(), plain);
}

/** Legacy raw opening helper (KOU_VAULT_KEY, no AAD). */
export function decryptField(field: EncryptedField): string {
  return openRaw(vaultKey(), field);
}

// Registered base domain from the Public Suffix List, private suffixes included: without that,
// a credential for `shop.co.uk` would also match `bank.co.uk`, and one for `victim.github.io`
// would match `evil.github.io`. Empty when the input has no registrable domain (a bare public
// suffix or garbage), so callers reject it instead of matching a shared suffix.
export function extractBaseDomain(url: string): string {
  const raw = url.trim();
  if (raw === "") return "";
  let host: string;
  try {
    host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    return "";
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host === "") return "";
  const parsed = parse(host, { allowPrivateDomains: true });
  if (parsed.isIp) return host;
  if (parsed.domain !== null) return parsed.domain;
  // A single-label local host is still an exact host; anything else without a domain is a
  // public suffix (`com`, `co.uk`, `github.io`) or an invalid host.
  if (host === "localhost") return host;
  return "";
}
export function isEncryptedField(v: unknown): v is EncryptedField {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o["iv"] === "string" && typeof o["data"] === "string";
}

export function isStoredCredential(v: unknown): v is StoredCredential {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o["id"] !== "string" || typeof o["title"] !== "string") return false;
  if (o["type"] === "login") {
    return (
      isEncryptedField(o["identifier"]) &&
      isEncryptedField(o["domain"]) &&
      isEncryptedField(o["password"])
    );
  }
  if (o["type"] === "card") {
    return (
      isEncryptedField(o["month"]) &&
      isEncryptedField(o["year"]) &&
      isEncryptedField(o["number"]) &&
      isEncryptedField(o["cvv"]) &&
      (o["domain"] === undefined || isEncryptedField(o["domain"]))
    );
  }
  return false;
}
function fieldAad(id: string, field: string): string {
  return `vault:${id}:${field}`;
}

function sealField(key: Buffer, id: string, field: string, plain: string): EncryptedField {
  return sealRaw(key, plain, fieldAad(id, field));
}

function openField(key: Buffer, id: string, field: string, sealed: EncryptedField, allowLegacy: boolean): string {
  try {
    return openRaw(key, sealed, fieldAad(id, field));
  } catch (err) {
    if (err instanceof Error && err.message.includes("truncated")) throw err;
    if (!allowLegacy) throw new Error("vault corrupted: credential authentication failed");
    try {
      return openRaw(key, sealed);
    } catch (legacyErr) {
      if (legacyErr instanceof Error && legacyErr.message.includes("truncated")) throw legacyErr;
      throw new Error("vault corrupted: credential authentication failed");
    }
  }
}

/** A whole copy, for the key that needs no PIN: the rule travels with what it opens. */
export const sealAuto = (credential: Credential, autoKey: Buffer): EncryptedField =>
  sealField(autoKey, credential.id, "auto", JSON.stringify(credential));

/** Null when it is not the copy of this credential: it asks again. */
export function openAuto({ id, type, auto }: StoredCredential, autoKey: Buffer): Credential | null {
  if (!isEncryptedField(auto)) return null;
  try {
    const credential = JSON.parse(openField(autoKey, id, "auto", auto, false)) as Credential;
    return credential.type === type ? credential : null;
  } catch {
    return null;
  }
}

/** The same credential under another key. What is used without asking has a key of its own and stays as it is. */
export function resealCredential(stored: StoredCredential, from: Buffer, to: Buffer, allowLegacy: boolean): StoredCredential {
  const { auto } = stored;
  return { ...sealCredential(openCredential(stored, from, allowLegacy), to), ...(auto !== undefined ? { auto } : {}) } as StoredCredential;
}

export const lastDigits = (number: string): string => number.replace(/\D/g, "").slice(-4);

export function sealCredential(credential: Credential, key: Buffer): StoredCredential {
  const id = credential.id;
  if (credential.type === "login") {
    const { password, identifier, domain, auto: _auto, ...clear } = credential;
    return {
      ...clear,
      identifier: sealField(key, id, "identifier", identifier),
      domain: sealField(key, id, "domain", domain),
      password: sealField(key, id, "password", password),
    };
  }
  const { number, cvv, month, year, domain, auto: _auto, ...clear } = credential;
  return {
    ...clear,
    last4: lastDigits(number),
    number: sealField(key, id, "number", number),
    cvv: sealField(key, id, "cvv", cvv),
    month: sealField(key, id, "month", String(month)),
    year: sealField(key, id, "year", String(year)),
    ...(domain !== undefined ? { domain: sealField(key, id, "domain", domain) } : {}),
  };
}

/** Without its rule, which `openAuto` reads. */
export function openCredential(stored: StoredCredential, key: Buffer, allowLegacy: boolean): Credential {
  if (stored.type === "login") {
    const { password, identifier, domain, auto: _auto, ...clear } = stored;
    return {
      ...clear,
      identifier: openField(key, stored.id, "identifier", identifier, allowLegacy),
      domain: openField(key, stored.id, "domain", domain, allowLegacy),
      password: openField(key, stored.id, "password", password, allowLegacy),
    };
  }
  const { number, cvv, month, year, domain, auto: _auto, last4: _last4, ...clear } = stored;
  return {
    ...clear,
    number: openField(key, stored.id, "number", number, allowLegacy),
    cvv: openField(key, stored.id, "cvv", cvv, allowLegacy),
    month: Number(openField(key, stored.id, "month", month, allowLegacy)),
    year: Number(openField(key, stored.id, "year", year, allowLegacy)),
    ...(domain !== undefined ? { domain: openField(key, stored.id, "domain", domain, allowLegacy) } : {}),
  };
}
export function derivePinKey(pin: string, salt: Buffer, pepper: Buffer): Promise<Buffer> {
  const password = Buffer.from(pin, "utf-8");
  const saltInput = Buffer.concat([salt, pepper]);
  return new Promise((resolveKey, reject) => {
    scrypt(password, saltInput, 32, SCRYPT_PARAMS, (err, key) => {
      if (err !== null) reject(err);
      else resolveKey(key);
    });
  });
}
