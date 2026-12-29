// PIN-protected vault: lifecycle, AAD binding, increasing persistent lockout and the
// one-way migration from the legacy KOU_VAULT_KEY vault, including rollback.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { withDir, withEnv, withVaultKey } from "../testing/toolkit.js";
import { sealRaw } from "./crypto.js";
import {
  VaultError,
  addCredential,
  changePin,
  createPin,
  encryptField,
  getCredential,
  loadVault,
  lockVault,
  lockoutFile,
  pepperFile,
  pinFile,
  unlockVault,
  vaultFile,
  vaultStatus,
} from "./store.js";

const LOGIN = { type: "login", title: "Personal", identifier: "me@example.com", password: "s3cret", domain: "google.com" } as const;
const CARD = { type: "card", title: "Visa", number: "4111111111111111", month: 6, year: 2027, cvv: "4111111111111111", domain: "stripe.com" } as const;

const isVaultError = (status: number, code: string) => (err: unknown): boolean => {
  assert.ok(err instanceof VaultError, `expected VaultError, got ${String(err)}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
  return true;
};

async function loginPassword(dataDir: string, id: string): Promise<string> {
  const credential = await getCredential(dataDir, id);
  assert.ok(credential !== null && credential.type === "login");
  return credential.password;
}

describe("the PIN vault", () => {
  it("creates, locks and unlocks a PIN vault, binds every field to its id and name, and changes the PIN with backup", () =>
    withEnv({ KOU_VAULT_KEY: undefined }, () =>
      withDir("kou-vault-pin-", async (dir) => {
        const initial = await vaultStatus(dir);
        assert.deepEqual([initial.hasPin, initial.unlocked, initial.legacy, initial.locked], [false, false, false, false]);
        await assert.rejects(createPin(dir, "12345"), /PIN must be exactly 6 digits/);
        const created = await createPin(dir, "123456");
        assert.deepEqual([created.hasPin, created.unlocked, created.locked, created.legacy], [true, true, false, false]);

        const login = await addCredential(dir, LOGIN);
        const second = await addCredential(dir, { ...LOGIN, title: "Other", password: "other-secret" });
        const card = await addCredential(dir, CARD);
        assert.deepEqual(await getCredential(dir, login.id), { ...LOGIN, id: login.id });
        assert.deepEqual(await getCredential(dir, card.id), { ...CARD, id: card.id });

        const rows = await loadVault(dir);
        const path = vaultFile(dir);
        const raw = (await readFile(path, "utf-8"));
        for (const secret of ["me@example.com", "s3cret", "4111111111111111", "google.com", "stripe.com"]) {
          assert.ok(!raw.includes(secret), `${secret} stayed in cleartext`);
        }
        // A sealed field moved to another credential or another field name fails authentication.
        const a = rows.find((r) => r.id === login.id)!;
        const b = rows.find((r) => r.id === second.id)!;
        assert.equal(a.type, "login");
        assert.equal(b.type, "login");
        if (a.type !== "login" || b.type !== "login") return;
        const swappedCredential = rows.map((r) => (r.id === second.id ? { ...b, password: a.password } : r));
        await writeFile(path, JSON.stringify(swappedCredential));
        await assert.rejects(getCredential(dir, second.id), /vault corrupted: credential authentication failed/);
        const swappedField = rows.map((r) => (r.id === second.id ? { ...b, identifier: b.password } : r));
        await writeFile(path, JSON.stringify(swappedField));
        await assert.rejects(getCredential(dir, second.id), /vault corrupted: credential authentication failed/);
        await writeFile(path, raw);

        lockVault(dir);
        const status = await vaultStatus(dir);
        assert.deepEqual([status.hasPin, status.unlocked, status.locked], [true, false, true]);
        await assert.rejects(getCredential(dir, login.id), isVaultError(423, "vault_locked"));
        await assert.rejects(unlockVault(dir, "654321"), isVaultError(403, "wrong_pin"));
        const unlocked = await unlockVault(dir, "123456");
        assert.equal(unlocked.unlocked, true);

        const changed = await changePin(dir, "123456", "999999");
        assert.equal(changed.unlocked, true);
        assert.equal(existsSync(`${path}.bak`), false, "the migration backup is cleaned after success");
        lockVault(dir);
        await assert.rejects(unlockVault(dir, "123456"), isVaultError(403, "wrong_pin"));
        await unlockVault(dir, "999999");
        assert.equal(await loginPassword(dir, login.id), "s3cret");

        const pinRaw = await readFile(pinFile(dir), "utf-8");
        assert.ok(!pinRaw.includes("123456") && !pinRaw.includes("999999"), "the PIN is not stored in the metadata");
        const pepper = (await readFile(pepperFile(dir), "utf-8")).trim();
        assert.equal(Buffer.from(pepper, "base64").length, 32);
        if (process.platform !== "win32") {
          for (const file of [path, pinFile(dir), pepperFile(dir), lockoutFile(dir)]) {
            assert.equal((await stat(file)).mode & 0o777, 0o600, `${file} is private`);
          }
        }
        assert.deepEqual((await loadVault(dir)).map((r) => [r.id, r.title, r.type]).sort(), [
          [login.id, "Personal", "login"],
          [second.id, "Other", "login"],
          [card.id, "Visa", "card"],
        ].sort());
      }),
    ));

  it("gives the cards of an earlier version their last digits when it opens", () =>
    withEnv({ KOU_VAULT_KEY: undefined }, () =>
      withDir("kou-vault-digits-", async (dir) => {
        await createPin(dir, "123456");
        const card = await addCredential(dir, CARD);
        const login = await addCredential(dir, LOGIN);
        const saved = await loadVault(dir);
        const before = saved.map((item) => {
          const { last4: _last4, ...earlier } = { last4: undefined, ...item };
          return earlier;
        });
        await writeFile(vaultFile(dir), JSON.stringify(before));
        lockVault(dir);
        await unlockVault(dir, "123456");
        assert.deepEqual(await loadVault(dir), saved);
        assert.deepEqual(await readdir(dirname(vaultFile(dir))).then((files) => files.filter((file) => /bak|backup/.test(file))), []);
        assert.deepEqual([await getCredential(dir, card.id), await getCredential(dir, login.id)], [{ ...CARD, id: card.id }, { ...LOGIN, id: login.id }]);
      })));

  it("keeps credentials saved during a PIN change and undoes a change cut before the new PIN was stored", () =>
    withEnv({ KOU_VAULT_KEY: undefined }, () =>
      withDir("kou-vault-cut-", async (dir) => {
        await createPin(dir, "123456");
        const first = await addCredential(dir, LOGIN);
        const [, during] = await Promise.all([changePin(dir, "123456", "999999"), addCredential(dir, { ...LOGIN, password: "during" })]);
        assert.deepEqual([await loginPassword(dir, first.id), await loginPassword(dir, during.id)], ["s3cret", "during"]);

        const [credentials, pin] = [await readFile(vaultFile(dir), "utf-8"), await readFile(pinFile(dir), "utf-8")];
        await changePin(dir, "999999", "111111");
        await writeFile(pinFile(dir), pin);
        await writeFile(`${vaultFile(dir)}.bak`, credentials);
        lockVault(dir);
        await unlockVault(dir, "999999");
        assert.equal(await loginPassword(dir, first.id), "s3cret");
        assert.equal(existsSync(`${vaultFile(dir)}.bak`), false);

        await writeFile(`${vaultFile(dir)}.bak`, "[]");
        await unlockVault(dir, "999999");
        assert.equal(await readFile(vaultFile(dir), "utf-8"), credentials, "a readable vault is never replaced");
      }),
    ));

  it("persists increasing lockout delays and resets them on a successful unlock", () =>
    withEnv({ KOU_VAULT_KEY: undefined }, () =>
      withDir("kou-vault-lockout-", async (dir) => {
        await createPin(dir, "123456");
        lockVault(dir);
        const t = 1_800_000_000_000;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await assert.rejects(unlockVault(dir, "000000", t), isVaultError(403, "wrong_pin"));
        }
        await assert.rejects(unlockVault(dir, "000000", t), (err: unknown) => {
          assert.ok(err instanceof VaultError);
          assert.equal(err.status, 429);
          assert.equal(err.code, "locked_out");
          assert.equal(err.retryAfterSeconds, 5);
          assert.equal(err.lockoutUntil, t + 5_000);
          return true;
        });
        // The right PIN cannot be tried while locked out.
        await assert.rejects(unlockVault(dir, "123456", t + 1_000), isVaultError(429, "locked_out"));
        assert.deepEqual(JSON.parse(await readFile(lockoutFile(dir), "utf-8")), {
          failures: 5,
          lockedUntil: t + 5_000,
        });
        await assert.rejects(unlockVault(dir, "000000", t + 5_000), (err: unknown) => {
          assert.ok(err instanceof VaultError);
          assert.equal(err.status, 429);
          assert.equal(err.retryAfterSeconds, 30);
          assert.equal(err.lockoutUntil, t + 35_000);
          return true;
        });
        await assert.rejects(unlockVault(dir, "000000", t + 35_000), (err: unknown) => {
          assert.ok(err instanceof VaultError);
          assert.equal(err.status, 429);
          assert.equal(err.retryAfterSeconds, 300);
          assert.equal(err.lockoutUntil, t + 335_000);
          return true;
        });
        const ok = await unlockVault(dir, "123456", t + 335_000);
        assert.equal(ok.unlocked, true);
        assert.equal(ok.lockoutUntil, null);
        assert.equal(ok.retryAfterSeconds, 0);
        assert.deepEqual(JSON.parse(await readFile(lockoutFile(dir), "utf-8")), { failures: 0, lockedUntil: 0 });
      }),
    ));

  it("migrates a legacy KOU_VAULT_KEY vault to a PIN with rollback and no key bypass afterwards", () =>
    withVaultKey(() =>
      withDir("kou-vault-migrate-", async (dir) => {
        await mkdir(dirname(vaultFile(dir)), { recursive: true });
        const legacy = [
          {
            id: "old-1",
            title: "Old",
            type: "login",
            identifier: encryptField("me@example.com"),
            domain: encryptField("example.com"),
            password: encryptField("s3cret"),
          },
        ];
        const legacyRaw = JSON.stringify(legacy, null, 2);
        await writeFile(vaultFile(dir), legacyRaw);
        assert.equal(await loginPassword(dir, "old-1"), "s3cret");

        // A directory where pin.json belongs forces the final write to fail after the
        // credentials were re-encrypted: everything must roll back.
        await mkdir(pinFile(dir), { recursive: true });
        await assert.rejects(createPin(dir, "123456"));
        assert.equal(await readFile(vaultFile(dir), "utf-8"), legacyRaw, "the legacy vault is restored");
        assert.equal(existsSync(`${vaultFile(dir)}.bak`), false, "the backup is cleaned up");
        assert.equal(existsSync(pepperFile(dir)), false, "the new pepper is rolled back");
        await rm(pinFile(dir), { recursive: true, force: true });

        // Cut after the credentials were sealed with a PIN key that was never stored.
        await writeFile(`${vaultFile(dir)}.bak`, legacyRaw);
        const sealed = sealRaw(Buffer.alloc(32, 7), "lost");
        await writeFile(vaultFile(dir), JSON.stringify([{ ...legacy[0], password: sealed, identifier: sealed, domain: sealed }]));
        const migrated = await createPin(dir, "123456");
        assert.deepEqual([migrated.hasPin, migrated.unlocked, migrated.legacy], [true, true, false]);
        assert.equal(existsSync(`${vaultFile(dir)}.bak`), false);
        assert.equal(await loginPassword(dir, "old-1"), "s3cret");
        const stored = await loadVault(dir);
        assert.equal(stored[0]?.id, "old-1");

        lockVault(dir);
        const status = await vaultStatus(dir);
        assert.deepEqual([status.hasPin, status.unlocked, status.locked, status.legacy], [true, false, true, false]);
        await assert.rejects(getCredential(dir, "old-1"), isVaultError(423, "vault_locked"));
        await assert.rejects(unlockVault(dir, "654321"), isVaultError(403, "wrong_pin"));
        await unlockVault(dir, "123456");
        assert.equal(await loginPassword(dir, "old-1"), "s3cret");
      }),
    ));
});
