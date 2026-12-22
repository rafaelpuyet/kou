import { createHash, createPublicKey, randomBytes, randomInt, verify } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { log } from "../../logger.js";
import { ensureMigrations, PAIR_LIMITS_SCHEMA, PUSH_SCHEMA } from "../../storage/migrations.js";
import { MAX_PAIR_ATTEMPTS, PAIR_WINDOW_MS } from "./http.js";

// Who may talk to this instance. A token per device, stored hashed: what is on disk cannot be
// replayed. Revoking takes effect on the next request, not on the next restart.

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  /** Ed25519 public key, base64 raw (32 bytes). Null until the app enrolls it. */
  publicKey: string | null;
  createdAt: number;
  lastSeen: number | null;
  revokedAt: number | null;
}

export interface PublicDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number | null;
  revoked: boolean;
  hasKey: boolean;
}

interface PairCode {
  code: string;
  expiresAt: number;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS = 10 * 60 * 1000;
const DEVICE_COLUMNS = `id, name, token_hash AS tokenHash, public_key AS publicKey,
  created_at AS createdAt, last_seen AS lastSeen, revoked_at AS revokedAt`;

/** Active devices at a time. Revoking one opens the spot for the next. */
export const MAX_DEVICES = 5;

/** Pairing strikes older than the longest backoff window are stale. */
export const PAIR_STRIKE_TTL_MS = PAIR_WINDOW_MS * 2 ** 4;
const PAIR_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

/** Secret the local server host uses to revoke any paired device. */
export function hostAdminTokenPath(dataDir: string): string {
  return join(dataDir, "push", "host-admin.token");
}

type PairedDevice = { token: string; device: PublicDevice };

export type PairAttemptResult =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** A raw Ed25519 key (32 bytes) in base64; anything else is not a device key. */
function normalizePublicKey(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const raw = Buffer.from(value, "base64");
    return raw.length === 32 ? raw.toString("base64") : null;
  } catch {
    return null;
  }
}

export class DeviceStore {
  private readonly file: string | undefined;
  private readonly memory: DatabaseSync | undefined;
  private closed = false;
  private pairCleanupTimer: ReturnType<typeof setInterval> | undefined;

  constructor(dataDir?: string) {
    if (dataDir === undefined) {
      const memory = new DatabaseSync(":memory:");
      memory.exec(PUSH_SCHEMA);
      memory.exec(PAIR_LIMITS_SCHEMA);
      this.memory = memory;
    } else {
      const dir = resolve(dataDir);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "kou.db");
      const db = new DatabaseSync(file);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        ensureMigrations(db, file);
      } finally {
        db.close();
      }
      this.file = file;
    }
    const cleanup = () => {
      try {
        this.cleanupPairLimits();
      } catch (error) {
        log.warn(
          `[push] could not clean expired pairing attempts: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    cleanup();
    this.pairCleanupTimer = setInterval(cleanup, PAIR_CLEANUP_INTERVAL_MS);
    this.pairCleanupTimer.unref();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pairCleanupTimer !== undefined) clearInterval(this.pairCleanupTimer);
    this.pairCleanupTimer = undefined;
    this.memory?.close();
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    if (this.memory !== undefined) return fn(this.memory);
    const db = new DatabaseSync(this.file as string);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** One pairing request against the persisted per-address budget; addresses are hashed. */
  consumePairAttempt(key: string, now = Date.now()): PairAttemptResult {
    const keyHash = hash(key);
    return this.withDb((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db
          .prepare(
            `SELECT window_ends AS windowEnds, attempts, strikes, updated_at AS updatedAt
             FROM push_pair_limits WHERE key_hash = ?`,
          )
          .get(keyHash) as
          | { windowEnds: number; attempts: number; strikes: number; updatedAt: number }
          | undefined;
        const stale = row === undefined || now - row.updatedAt >= PAIR_STRIKE_TTL_MS;
        let strikes = stale ? 0 : row.strikes;
        let windowEnds = row?.windowEnds ?? 0;
        let attempts = row?.attempts ?? 0;
        if (stale || now >= windowEnds) {
          windowEnds = now + PAIR_WINDOW_MS * 2 ** Math.min(strikes, 4);
          attempts = 0;
        }
        if (attempts >= MAX_PAIR_ATTEMPTS) {
          strikes = Math.min(strikes + 1, 4);
          this.writePairLimit(db, keyHash, windowEnds, attempts, strikes, now);
          db.exec("COMMIT");
          return { allowed: false, retryAfterSeconds: Math.ceil((windowEnds - now) / 1_000) };
        }
        attempts += 1;
        this.writePairLimit(db, keyHash, windowEnds, attempts, strikes, now);
        db.exec("COMMIT");
        return { allowed: true };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Keep the original failure.
        }
        throw error;
      }
    });
  }

  cleanupPairLimits(now = Date.now()): number {
    return this.withDb((db) => {
      const info = db
        .prepare("DELETE FROM push_pair_limits WHERE updated_at <= ?")
        .run(now - PAIR_STRIKE_TTL_MS);
      return Number(info.changes);
    });
  }

  private writePairLimit(
    db: DatabaseSync,
    keyHash: string,
    windowEnds: number,
    attempts: number,
    strikes: number,
    updatedAt: number,
  ): void {
    db.prepare(
      `INSERT INTO push_pair_limits(key_hash, window_ends, attempts, strikes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key_hash) DO UPDATE SET
         window_ends = excluded.window_ends,
         attempts = excluded.attempts,
         strikes = excluded.strikes,
         updated_at = excluded.updated_at`,
    ).run(keyHash, windowEnds, attempts, strikes, updatedAt);
  }

  /** A short code the server prints; anyone holding it can pair once, before it expires. */
  newPairCode(now = Date.now()): string {
    return this.withDb((db) => {
      db.prepare("DELETE FROM push_codes WHERE expires_at <= ?").run(now);
      const exists = db.prepare("SELECT 1 FROM push_codes WHERE code = ?");
      let code = "";
      do {
        code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      } while (exists.get(code) !== undefined);
      db.prepare("INSERT INTO push_codes(code, expires_at) VALUES (?, ?)").run(code, now + CODE_TTL_MS);
      return code;
    });
  }

  currentCode(now = Date.now()): { code: string; expiresAt: number } | null {
    return this.withDb((db) => {
      const row = db
        .prepare("SELECT code, expires_at AS expiresAt FROM push_codes WHERE expires_at > ? ORDER BY rowid DESC LIMIT 1")
        .get(now) as PairCode | undefined;
      return row === undefined ? null : { code: row.code, expiresAt: row.expiresAt };
    });
  }

  /** A valid code stays usable if the owner still needs to make room for the device. */
  redeem(code: string, name: string, publicKey?: undefined, now?: number): PairedDevice | null;
  redeem(
    code: string,
    name: string,
    publicKey: unknown,
    now?: number,
  ): PairedDevice | "already_linked" | null;
  redeem(
    code: string,
    name: string,
    publicKey: unknown,
    now: number,
    limit: number,
  ): PairedDevice | "full" | "already_linked" | null;
  redeem(
    code: string,
    name: string,
    publicKey?: unknown,
    now = Date.now(),
    limit = Infinity,
  ): PairedDevice | "full" | "already_linked" | null {
    const wanted = code.trim().toUpperCase();
    return this.withDb((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const entry = db
          .prepare("SELECT code, expires_at AS expiresAt FROM push_codes WHERE code = ?")
          .get(wanted) as PairCode | undefined;
        if (entry === undefined) {
          db.exec("ROLLBACK");
          return null;
        }
        if (entry.expiresAt <= now) {
          db.prepare("DELETE FROM push_codes WHERE code = ?").run(wanted);
          db.exec("COMMIT");
          return null;
        }
        const key = normalizePublicKey(publicKey);
        if (key !== null) {
          const duplicate = db
            .prepare("SELECT 1 FROM push_devices WHERE revoked_at IS NULL AND public_key = ? LIMIT 1")
            .get(key);
          if (duplicate !== undefined) {
            db.exec("ROLLBACK");
            return "already_linked";
          }
        }
        const active = db
          .prepare("SELECT COUNT(*) AS n FROM push_devices WHERE revoked_at IS NULL")
          .get() as { n: number } | undefined;
        if (Number(active?.n ?? 0) >= limit) {
          db.exec("ROLLBACK");
          return "full";
        }
        db.prepare("DELETE FROM push_codes WHERE code = ?").run(wanted);
        const token = randomBytes(32).toString("hex");
        const device: Device = {
          id: randomBytes(6).toString("hex"),
          name: name.trim() === "" ? "phone" : name.trim(),
          tokenHash: hash(token),
          publicKey: key,
          createdAt: now,
          lastSeen: null,
          revokedAt: null,
        };
        db.prepare(
          `INSERT INTO push_devices(id, name, token_hash, public_key, created_at, last_seen, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          device.id,
          device.name,
          device.tokenHash,
          device.publicKey,
          device.createdAt,
          device.lastSeen,
          device.revokedAt,
        );
        db.exec("COMMIT");
        return { token, device: this.public(device) };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Keep the original failure.
        }
        throw error;
      }
    });
  }

  auth(token: string, now = Date.now()): PublicDevice | null {
    return this.withDb((db) => {
      const device = this.deviceForToken(db, token);
      if (device === null) return null;
      device.lastSeen = now;
      db.prepare("UPDATE push_devices SET last_seen = ? WHERE id = ?").run(now, device.id);
      return this.public(device);
    });
  }

  /** The app enrolls or rotates its key; it never travels in an approval. */
  setPublicKey(token: string, publicKey: unknown): boolean {
    const normalized = normalizePublicKey(publicKey);
    if (normalized === null) return false;
    return this.withDb((db) => {
      const device = this.deviceForToken(db, token);
      if (device === null) return false;
      db.prepare("UPDATE push_devices SET public_key = ? WHERE id = ?").run(normalized, device.id);
      return true;
    });
  }

  /** Ed25519 over the server challenge. False for no key, revoked device or bad signature. */
  verifySignature(token: string, challenge: string, signature: unknown): boolean {
    if (typeof signature !== "string" || signature.trim() === "") return false;
    return this.withDb((db) => {
      const device = this.deviceForToken(db, token);
      if (device?.publicKey === null || device?.publicKey === undefined) return false;
      try {
        const key = createPublicKey({
          key: Buffer.concat([ED25519_SPKI, Buffer.from(device.publicKey, "base64")]),
          format: "der",
          type: "spki",
        });
        return verify(null, Buffer.from(challenge, "utf8"), key, Buffer.from(signature, "base64"));
      } catch {
        return false;
      }
    });
  }

  private deviceForToken(db: DatabaseSync, token: string): Device | null {
    if (token === "") return null;
    const row = db
      .prepare(`SELECT ${DEVICE_COLUMNS} FROM push_devices WHERE revoked_at IS NULL AND token_hash = ?`)
      .get(hash(token)) as Device | undefined;
    return row ?? null;
  }

  revoke(id: string, now = Date.now()): boolean {
    return this.withDb((db) => {
      const info = db
        .prepare("UPDATE push_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(now, id);
      return Number(info.changes) > 0;
    });
  }

  list(): PublicDevice[] {
    return this.withDb((db) => {
      const rows = db
        .prepare(`SELECT ${DEVICE_COLUMNS} FROM push_devices ORDER BY rowid`)
        .all() as unknown as Device[];
      return rows.map((device) => this.public(device));
    });
  }

  count(): number {
    return this.withDb((db) => {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM push_devices WHERE revoked_at IS NULL")
        .get() as { n: number } | undefined;
      return Number(row?.n ?? 0);
    });
  }

  private public(device: Device): PublicDevice {
    return {
      id: device.id,
      name: device.name,
      createdAt: device.createdAt,
      lastSeen: device.lastSeen,
      revoked: device.revokedAt !== null,
      hasKey: device.publicKey !== null,
    };
  }
}
