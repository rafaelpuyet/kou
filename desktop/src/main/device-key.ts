import { createPrivateKey, createPublicKey, randomBytes, sign as signBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeStorage } from "electron";

// Ed25519 private keys in PKCS#8 DER start with this fixed prefix before the 32-byte seed.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export class DeviceKey {
  private readonly path: string;
  private seed: Buffer | null = null;

  constructor(userDataDir: string) {
    this.path = join(userDataDir, "device-key.json");
  }

  private loadSeed(): Buffer {
    if (this.seed) return this.seed;
    if (existsSync(this.path)) {
      try {
        const stored = JSON.parse(readFileSync(this.path, "utf8")) as { seed?: string };
        if (stored.seed && safeStorage.isEncryptionAvailable()) {
          const decoded = Buffer.from(stored.seed, "base64");
          const raw = safeStorage.decryptString(decoded);
          const seed = Buffer.from(raw, "base64");
          if (seed.length === 32) {
            this.seed = seed;
            return seed;
          }
        }
      } catch {
        // Fall through to a fresh key.
      }
    }
    const seed = randomBytes(32);
    this.seed = seed;
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(seed.toString("base64")).toString("base64");
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, `${JSON.stringify({ seed: encrypted })}\n`, { encoding: "utf8", mode: 0o600 });
    }
    return seed;
  }

  private privateKey() {
    return createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, this.loadSeed()]),
      format: "der",
      type: "pkcs8",
    });
  }

  publicKey(): string {
    const spki = createPublicKey(this.privateKey()).export({ format: "der", type: "spki" });
    return Buffer.from(spki).subarray(SPKI_ED25519_PREFIX.length).toString("base64");
  }

  sign(challenge: string): string {
    const signature = signBytes(null, Buffer.from(challenge, "utf8"), this.privateKey());
    return signature.toString("base64");
  }
}
