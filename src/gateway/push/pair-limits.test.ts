import { deepEqual, equal, notEqual, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DeviceStore, PAIR_STRIKE_TTL_MS } from "./devices.js";
import { MAX_PAIR_ATTEMPTS, PAIR_WINDOW_MS } from "./http.js";

test("persists pair attempts, throttles, and hashes the address", () => {
  const dir = mkdtempSync(join(tmpdir(), "kou-pair-limits-"));
  const now = Date.now();
  const address = "203.0.113.7";
  try {
    const store = new DeviceStore(dir);
    try {
      for (let i = 0; i < MAX_PAIR_ATTEMPTS; i += 1) {
        deepEqual(store.consumePairAttempt(address, now), { allowed: true });
      }
      const blocked = store.consumePairAttempt(address, now);
      equal(blocked.allowed, false);
      ok(!blocked.allowed && blocked.retryAfterSeconds > 0);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(join(dir, "kou.db"));
    try {
      const row = db.prepare("SELECT key_hash AS keyHash, strikes FROM push_pair_limits").get() as
        | { keyHash: string; strikes: number }
        | undefined;
      ok(row !== undefined);
      notEqual(row.keyHash, address);
      equal(row.keyHash.length, 64);
      equal(row.strikes, 1);
      const raw = JSON.stringify(db.prepare("SELECT * FROM push_pair_limits").all());
      equal(raw.includes(address), false);
    } finally {
      db.close();
    }
    const reopened = new DeviceStore(dir);
    try {
      equal(reopened.consumePairAttempt(address, now).allowed, false);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expires stale strikes and resets the window", () => {
  const store = new DeviceStore();
  const now = 1_700_000_000_000;
  const address = "198.51.100.9";
  try {
    for (let i = 0; i < MAX_PAIR_ATTEMPTS; i += 1) {
      equal(store.consumePairAttempt(address, now).allowed, true);
    }
    const blocked = store.consumePairAttempt(address, now);
    equal(blocked.allowed, false);
    const nextWindowNow = now + PAIR_WINDOW_MS + 1;
    // The strike from the active window still doubles the next window.
    equal(store.consumePairAttempt(address, nextWindowNow).allowed, true);
    for (let i = 1; i < MAX_PAIR_ATTEMPTS; i += 1) {
      equal(store.consumePairAttempt(address, nextWindowNow).allowed, true);
    }
    const blockedAgain = store.consumePairAttempt(address, nextWindowNow);
    equal(blockedAgain.allowed, false);
    ok(!blockedAgain.allowed && blockedAgain.retryAfterSeconds > PAIR_WINDOW_MS / 1_000);
    const staleNow = nextWindowNow + PAIR_STRIKE_TTL_MS + 1;
    equal(store.cleanupPairLimits(staleNow), 1);
    equal(store.consumePairAttempt(address, staleNow).allowed, true);
    for (let i = 1; i < MAX_PAIR_ATTEMPTS; i += 1) {
      equal(store.consumePairAttempt(address, staleNow).allowed, true);
    }
    const blockedFresh = store.consumePairAttempt(address, staleNow);
    equal(blockedFresh.allowed, false);
    ok(!blockedFresh.allowed && blockedFresh.retryAfterSeconds === PAIR_WINDOW_MS / 1_000);
  } finally {
    store.close();
  }
});

test("cleans stale counters when the store opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "kou-pair-limits-"));
  try {
    const old = Date.now() - PAIR_STRIKE_TTL_MS - 1;
    const store = new DeviceStore(dir);
    try {
      equal(store.consumePairAttempt("192.0.2.10", old).allowed, true);
    } finally {
      store.close();
    }
    const reopened = new DeviceStore(dir);
    try {
      const db = new DatabaseSync(join(dir, "kou.db"));
      try {
        const row = db.prepare("SELECT COUNT(*) AS n FROM push_pair_limits").get() as { n: number };
        equal(Number(row.n), 0);
      } finally {
        db.close();
      }
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
