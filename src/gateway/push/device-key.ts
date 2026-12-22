import { createPublicKey, type KeyObject } from "node:crypto";

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** A raw Ed25519 key (32 bytes) in base64; anything else is not a device key. */
export function normalizePublicKey(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const raw = Buffer.from(value, "base64");
    return raw.length === 32 ? raw.toString("base64") : null;
  } catch {
    return null;
  }
}

export function devicePublicKey(publicKey: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI, Buffer.from(publicKey, "base64")]),
    format: "der",
    type: "spki",
  });
}
