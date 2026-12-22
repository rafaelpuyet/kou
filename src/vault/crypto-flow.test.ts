// The encrypted vault: a credential goes in and comes back field by field, a
// tampered or unreadable file is refused instead of being rewritten, and no
// plaintext ever lands on disk.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { withDir, withEnv, withVaultKey } from "../testing/toolkit.js";
import type { EncryptedField, StoredCredential } from "./types.js";
import { addCredential, decryptField, encryptField, getCredential, loadVault, removeCredential, vaultFile } from "./store.js";

const LOGIN = { type: "login", title: "Personal", identifier: "me@example.com", password: "s3cret", domain: "google.com" } as const;
const CARD = { type: "card", title: "Visa", number: "4111111111111111", month: 6, year: 2027, cvv: "4111111111111111", domain: "stripe.com" } as const;
const PLAINTEXTS = ["me@example.com", "google.com", "s3cret", "4111111111111111", "stripe.com"];

function sealedFields(stored: StoredCredential[]): EncryptedField[] {
  return stored.flatMap((c) =>
    c.type === "login" ? [c.identifier, c.domain, c.password] : [c.number, c.cvv, c.month, c.year, ...(c.domain ? [c.domain] : [])],
  );
}

describe("the vault", () => {
  it("round-trips every field with a fresh IV, keeps concurrent saves and removes only one", () =>
    withVaultKey(() =>
      withDir("kou-vault-", async (dir) => {
        const [login, card] = await Promise.all([addCredential(dir, LOGIN), addCredential(dir, CARD)]);
        assert.deepEqual(login, { id: login.id, title: "Personal", type: "login" });
        assert.deepEqual(card, { id: card.id, title: "Visa", type: "card" });
        assert.notEqual(login.id, card.id);
        const fields = sealedFields(await loadVault(dir));
        assert.equal(fields.length, 8);
        assert.equal(new Set(fields.map((f) => f.iv)).size, fields.length, "one fresh IV per sealed field");
        const raw = await readFile(vaultFile(dir), "utf-8");
        for (const secret of PLAINTEXTS) assert.ok(!raw.includes(secret), `${secret} stayed in cleartext`);
        assert.deepEqual(await getCredential(dir, login.id), {
          type: "login", id: login.id, title: "Personal", identifier: "me@example.com", password: "s3cret", domain: "google.com",
        });
        assert.deepEqual(await getCredential(dir, card.id), {
          type: "card", id: card.id, title: "Visa", number: "4111111111111111", month: 6, year: 2027, cvv: "4111111111111111", domain: "stripe.com",
        });
        const again = encryptField("s3cret");
        assert.notEqual(again.data, encryptField("s3cret").data, "same plaintext seals differently every time");
        assert.equal(decryptField(again), "s3cret");
        assert.equal(await removeCredential(dir, login.id), true);
        assert.equal(await removeCredential(dir, login.id), false);
        assert.deepEqual((await loadVault(dir)).map((c) => c.title), ["Visa"]);
      }),
    ));

  it("refuses a field truncated under the tag", () =>
    withVaultKey(async () => {
      const sealed = encryptField("s3cret");
      assert.throws(() => decryptField({ iv: sealed.iv, data: sealed.data.slice(0, 16) }), /vault corrupted: credential entry is truncated/);
    }));

  it("refuses a malformed entry and never drops it on the next write", () =>
    withVaultKey(() =>
      withDir("kou-vault-", async (dir) => {
        const created = await addCredential(dir, LOGIN);
        const path = vaultFile(dir);
        const good = await readFile(path, "utf-8");
        const rows: Array<{ label: string; corrupt: (raw: string) => string; error: RegExp }> = [
          { label: "invalid JSON", corrupt: () => "{not json", error: /vault corrupted: invalid JSON/ },
          { label: "not an array", corrupt: () => '{"id":"x"}', error: /vault corrupted: expected an array/ },
          { label: "missing a sealed field", corrupt: (raw) => { const all = JSON.parse(raw) as Array<Record<string, unknown>>; const broken = { ...all[0] }; delete broken["password"]; return JSON.stringify([...all, broken]); }, error: /1 invalid credential entry at index 1/ },
          { label: "foreign type", corrupt: (raw) => JSON.stringify([...JSON.parse(raw), { id: "x", title: "y", type: "note" }]), error: /1 invalid credential entry at index 1/ },
        ];
        for (const row of rows) {
          const corrupted = row.corrupt(good);
          await writeFile(path, corrupted, "utf-8");
          await assert.rejects(loadVault(dir), row.error, row.label);
          await assert.rejects(removeCredential(dir, created.id), row.error, row.label);
          assert.equal(await readFile(path, "utf-8"), corrupted, `${row.label}: the failed write left it alone`);
          await writeFile(path, good, "utf-8");
        }
      }),
    ));

  it("treats an unreadable vault as unreadable, never as empty or overwritable", () =>
    withVaultKey(() =>
      withDir("kou-vault-", async (dir) => {
        const path = vaultFile(dir);
        await mkdir(dirname(path), { recursive: true });
        await mkdir(path);
        const unreadable = (err: unknown) => { assert.equal((err as Error).message, `vault unreadable: ${path}`); return true; };
        await assert.rejects(loadVault(dir), unreadable);
        await assert.rejects(addCredential(dir, LOGIN), unreadable);
        assert.deepEqual(await readdir(path), []);
        assert.deepEqual(await readdir(dirname(path)), ["credentials.json"]);
      }),
    ));

  it("fails clearly without a key and leaves nothing half-written", () =>
    withDir("kou-vault-", async (dir) => {
      for (const [label, key, error] of [
        ["no key", undefined, /vault key not configured/],
        ["wrong length", "abc", /vault key must be 64 hex chars/],
      ] as Array<[string, string | undefined, RegExp]>) {
        await withEnv({ KOU_VAULT_KEY: key }, async () => {
          await assert.rejects(addCredential(dir, LOGIN), error, label);
          assert.deepEqual(await loadVault(dir), [], label);
        });
      }
      assert.deepEqual(await readdir(dir), [], "no vault file was created");
    }));
});
