import { it } from "node:test";
import { sign } from "node:crypto";
import assert from "node:assert/strict";
import { withDir } from "../../testing/toolkit.js";
import { addCredential, getCredential, lockVault } from "../../vault/store.js";
import { auth, deviceKey, post, rig } from "../push-test-helpers.js";

it("manages the PIN vault over the authenticated API without leaking secrets", () =>
  withDir("kou-push-vault-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    try {
      assert.equal((await fetch(`${r.base}/vault/status`)).status, 401);
      const get = async (path: string) => await fetch(`${r.base}${path}`, { headers: auth(r.token) });
      const initial = (await (await get("/vault/status")).json()) as {
        hasPin: boolean;
        unlocked: boolean;
        locked: boolean;
        legacy: boolean;
        lockoutUntil: number | null;
        retryAfterSeconds: number;
      };
      assert.deepEqual(
        [initial.hasPin, initial.unlocked, initial.locked, initial.legacy, initial.lockoutUntil, initial.retryAfterSeconds],
        [false, false, false, false, null, 0],
      );
      // No PIN on a fresh install: clear locked error, not a crash.
      const unavailable = await get("/vault/credentials");
      assert.equal(unavailable.status, 423);
      const unavailableBody = (await unavailable.json()) as { code?: string; error?: string };
      assert.equal(unavailableBody.code, "vault_pin_not_set");
      assert.match(unavailableBody.error ?? "", /set a PIN in Settings/);

      assert.equal((await post(r.base, "/vault/pin", { pin: "12345" }, r.token)).status, 400);
      const createdRes = await post(r.base, "/vault/pin", { pin: "123456" }, r.token);
      assert.equal(createdRes.status, 200);
      const createdText = await createdRes.text();
      assert.equal((JSON.parse(createdText) as { unlocked: boolean }).unlocked, true);

      const badDomain = await post(
        r.base,
        "/vault/credentials",
        { type: "login", title: "Shop", identifier: "me@example.com", password: "pw", domain: "co.uk" },
        r.token,
      );
      assert.equal(badDomain.status, 400);
      assert.match(((await badDomain.json()) as { error?: string }).error ?? "", /invalid domain/);
      const loginRes = await post(
        r.base,
        "/vault/credentials",
        {
          type: "login",
          title: "Shop",
          identifier: "me@example.com",
          password: "s3cret-value",
          domain: "https://shop.example.com/login",
        },
        r.token,
      );
      assert.equal(loginRes.status, 200);
      const loginText = await loginRes.text();
      const login = JSON.parse(loginText) as { id: string; title: string; type: string };
      assert.deepEqual(Object.keys(login).sort(), ["id", "title", "type"]);
      const badCard = await post(
        r.base,
        "/vault/credentials",
        { type: "card", title: "Visa", number: "4111111111111111", expiry: "13/27", cvv: "123", domain: "example.com" },
        r.token,
      );
      assert.equal(badCard.status, 400);
      const cardRes = await post(
        r.base,
        "/vault/credentials",
        { type: "card", title: "Visa", number: "4111 1111 1111 1111", expiry: "06/27", cvv: "123", domain: "pay.example.com" },
        r.token,
      );
      assert.equal(cardRes.status, 200);
      const cardText = await cardRes.text();
      const card = JSON.parse(cardText) as { id: string; title: string; type: string };
      const storedLogin = await getCredential(dir, login.id);
      const storedCard = await getCredential(dir, card.id);
      assert.equal(storedLogin?.type === "login" ? storedLogin.domain : "", "example.com");
      assert.equal(
        storedCard?.type === "card" ? `${storedCard.month}/${storedCard.year}/${String(storedCard.domain)}` : "",
        "6/2027/undefined",
        "a card belongs to no site, whatever an older client sends",
      );

      const listRes = await get("/vault/credentials");
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      const list = JSON.parse(listText) as { credentials: Array<Record<string, unknown>> };
      assert.deepEqual(
        list.credentials.map((c) => [c.id, c.title, c.type]).sort(),
        [
          [card.id, "Visa", "card"],
          [login.id, "Shop", "login"],
        ].sort(),
      );
      assert.deepEqual(list.credentials.map((c) => [c.identifier, c.domain, c.expiry]), [["me@example.com", "example.com", undefined], [undefined, undefined, "06/27"]]);
      for (const secret of ["s3cret-value", "4111111111111111", "123456", "pay.example.com"]) {
        for (const text of [createdText, loginText, cardText, listText]) {
          assert.ok(!text.includes(secret), `${secret} never appears in an API response`);
        }
      }

      const lockRes = await post(r.base, "/vault/lock", {}, r.token);
      assert.equal(lockRes.status, 200);
      assert.equal(((await lockRes.json()) as { locked: boolean }).locked, true);
      assert.equal((await get("/vault/credentials")).status, 423);
      assert.equal(
        (await post(
          r.base,
          "/vault/credentials",
          { type: "login", title: "Other", identifier: "x", password: "y", domain: "example.com" },
          r.token,
        )).status,
        423,
      );
      const wrongRes = await post(r.base, "/vault/unlock", { pin: "654321" }, r.token);
      assert.equal(wrongRes.status, 403);
      const wrongText = await wrongRes.text();
      assert.equal((JSON.parse(wrongText) as { code?: string }).code, "wrong_pin");
      assert.ok(!wrongText.includes("654321") && !wrongText.includes("123456"));
      const unlockedRes = await post(r.base, "/vault/unlock", { pin: "123456" }, r.token);
      assert.equal(unlockedRes.status, 200);
      assert.equal(((await unlockedRes.json()) as { unlocked: boolean }).unlocked, true);

      assert.equal((await post(r.base, "/vault/credentials/remove", { id: login.id }, r.token)).status, 200);
      assert.equal((await post(r.base, "/vault/credentials/remove", { id: login.id }, r.token)).status, 404);
      assert.equal(
        (await post(r.base, "/vault/pin/change", { currentPin: "123456", newPin: "999999" }, r.token)).status,
        200,
      );
      assert.equal(
        (await post(r.base, "/vault/pin/change", { currentPin: "123456", newPin: "888888" }, r.token)).status,
        403,
      );
    } finally {
      r.close();
    }
  }));
it("changes how a saved item is used without asking only with the PIN", () =>
  withDir("kou-push-vault-auto-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    try {
      const send = async (path: string, body: object) => (await post(r.base, path, body, r.token)).status;
      const read = async () => ((await (await fetch(`${r.base}/vault/credentials`, { headers: auth(r.token) })).json()) as { credentials: Array<{ id: string; last4?: string; auto?: object }> }).credentials[0];
      assert.equal(await send("/vault/pin", { pin: "123456" }), 200);
      assert.equal(await send("/vault/credentials", { type: "card", title: "Visa", number: "4111111111111111", expiry: "06/27", cvv: "123" }), 200);
      const id = (await read())?.id;
      assert.deepEqual(await read(), { id, title: "Visa", type: "card", last4: "1111", expiry: "06/27" });
      const auto = { currency: "CLP", perPurchase: 30_000, perMonth: null, shops: ["https://www.shop.example/cart"] };
      assert.equal(await send("/vault/credentials/auto", { id, auto }), 400, "no PIN");
      assert.equal(await send("/vault/credentials/auto", { id, auto, pin: "000000" }), 403);
      assert.equal(await send("/vault/credentials/auto", { id, auto, pin: "123456" }), 200);
      assert.deepEqual((await read())?.auto, { ...auto, shops: ["shop.example"], spent: 0 });
      assert.equal(await send("/vault/pin/change", { currentPin: "123456", newPin: "654321" }), 200);
      assert.deepEqual((await read())?.auto, { ...auto, shops: ["shop.example"], spent: 0 }, "kept through a PIN change");
      assert.equal(await send("/vault/credentials/auto", { id, auto: null }), 200, "asking again takes no PIN");
      assert.equal((await read())?.auto, undefined);
    } finally {
      r.close();
    }
  }));
it("edits a saved item with the PIN, keeping what was left empty and its rule", () =>
  withDir("kou-push-vault-edit-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    try {
      const send = async (path: string, body: object) => (await post(r.base, path, body, r.token)).status;
      const pin = "123456";
      assert.equal(await send("/vault/pin", { pin }), 200);
      const { id } = (await (await post(r.base, "/vault/credentials", { type: "login", title: "Shop", identifier: "me", password: "old pass", domain: "example.com" }, r.token)).json()) as { id: string };
      assert.equal(await send("/vault/credentials/auto", { id, auto: {}, pin }), 200);
      assert.equal(await send("/vault/credentials/update", { id, title: "Store" }), 400, "no PIN");
      assert.equal(await send("/vault/credentials/update", { id, title: "Store", pin: "000000" }), 403);
      assert.equal(await send("/vault/credentials/update", { id, domain: "co.uk", pin }), 400);
      assert.equal(await send("/vault/credentials/update", { id: "other", title: "Store", pin }), 404);
      assert.equal(await send("/vault/credentials/update", { id, title: "Store", identifier: "you", password: "", domain: "https://shop.example.net/in", pin }), 200);
      const kept = { id, type: "login", title: "Store", identifier: "you", password: "old pass", domain: "example.net", auto: {} };
      assert.deepEqual(await getCredential(dir, id), kept);
      lockVault(dir);
      assert.deepEqual(await getCredential(dir, id), kept, "the copy used without asking changed too");
      assert.equal(await send("/vault/credentials/update", { id, password: "new pass", pin }), 200);
      assert.equal(await send("/vault/credentials/auto", { id, auto: null }), 200);
      const { auto: _rule, ...asking } = kept;
      assert.deepEqual(await getCredential(dir, id), { ...asking, password: "new pass" });

      const card = { type: "card", title: "Visa", number: "4111 1111 1111 1111", expiry: "05/99", cvv: "123" };
      for (const wrong of [{ number: "4111 1111 1111 1112" }, { number: "4111" }, { expiry: "05/20" }, { expiry: "13/99" }]) {
        assert.equal(await send("/vault/credentials", { ...card, ...wrong }), 400, JSON.stringify(wrong));
      }
      assert.equal(await send("/vault/credentials", card), 200);
      const old = await addCredential(dir, { type: "card", title: "Old", number: "4111111111111112", month: 5, year: 2020, cvv: "123" });
      assert.equal(await send("/vault/credentials/update", { id: old.id, title: "Older", expiry: "05/20", pin }), 200, "what was saved before is not questioned");
      assert.equal(await send("/vault/credentials/update", { id: old.id, expiry: "06/20", pin }), 400);
    } finally {
      r.close();
    }
  }));
it("persists the vault lockout across a server restart", () =>
  withDir("kou-push-vault-restart-", async (dir) => {
    const first = await rig(dir, { dataDir: dir });
    try {
      assert.equal((await post(first.base, "/vault/pin", { pin: "123456" }, first.token)).status, 200);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        assert.equal(
          (await post(first.base, "/vault/unlock", { pin: "000000" }, first.token)).status,
          403,
        );
      }
      const fifth = await post(first.base, "/vault/unlock", { pin: "000000" }, first.token);
      assert.equal(fifth.status, 429);
      const fifthBody = (await fifth.json()) as { code?: string; retryAfterSeconds?: number };
      assert.equal(fifthBody.code, "locked_out");
      assert.ok((fifthBody.retryAfterSeconds ?? 0) > 0);
    } finally {
      first.close();
    }
    lockVault(dir);
    const second = await rig(dir, { dataDir: dir });
    try {
      const again = await post(second.base, "/vault/unlock", { pin: "123456" }, second.token);
      assert.equal(again.status, 429);
      assert.equal(((await again.json()) as { code?: string }).code, "locked_out");
      const status = (await (
        await fetch(`${second.base}/vault/status`, { headers: auth(second.token) })
      ).json()) as { locked: boolean; unlocked: boolean; lockoutUntil: number | null };
      assert.deepEqual([status.locked, status.unlocked], [true, false]);
      assert.ok((status.lockoutUntil ?? 0) > Date.now());
    } finally {
      second.close();
    }
  }));
it("asks for the PIN on every vault fill approval while keeping the card signature", () =>
  withDir("kou-push-vault-approval-", async (dir) => {
    const key = deviceKey();
    const r = await rig(dir, { dataDir: dir, publicKey: key.raw, approvalTimeout: 8000 });
    try {
      assert.equal((await post(r.base, "/vault/pin", { pin: "123456" }, r.token)).status, 200);
      assert.equal(
        (await post(
          r.base,
          "/vault/credentials",
          { type: "card", title: "Visa", number: "4111111111111111", expiry: "06/27", cvv: "123", domain: "example.com" },
          r.token,
        )).status,
        200,
      );
      assert.equal((await post(r.base, "/vault/lock", {}, r.token)).status, 200);
      const picked: string[] = [];
      let happened = (_id: string | null): void => undefined;
      const vault = {
        use: { type: "card" as const, site: "example.com", logo: "data:image/png;base64,AA==", accounts: [{ id: "a", title: "Visa" }, { id: "b", title: "Other" }] },
        choose: (id: string) => id !== "x" && picked.push(id) > 0,
        automatic: false,
        used: new Promise<string | null>((resolve) => { happened = resolve; }),
      };
      const issue = (reason: string) =>
        r.channel.requestApproval("owner", {
          vault,
          tool: "vault",
          args: { action: "fill", type: "card", requiresDeviceSignature: true },
          reason,
        });
      const pendingApprovals = async () => {
        const page = (await (
          await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })
        ).json()) as {
          events: Array<{
            kind: string;
            requestId: string;
            challenge?: string;
            requiresSignature?: boolean;
            requiresVaultUnlock?: boolean;
            tool?: string;
            args?: unknown;
            recovery?: unknown;
          }>;
        };
        return page;
      };
      const answer = issue("card");
      const page = await pendingApprovals();
      const approval = page.events.find((e) => e.kind === "approval");
      assert.ok(approval !== undefined);
      assert.equal(approval.requiresSignature, true);
      assert.equal(approval.requiresVaultUnlock, true);
      assert.ok(approval.challenge !== undefined && approval.challenge !== "");
      assert.ok(!JSON.stringify(page).includes('"tool"') && !JSON.stringify(page).includes('"args"'));
      const signature = sign(null, Buffer.from(approval.challenge, "utf8"), key.privateKey).toString("base64");
      const unsigned = await post(r.base, "/answer", { requestId: approval.requestId, side: "once" }, r.token);
      assert.equal(unsigned.status, 403, "a card still needs the device signature");
      const stillLocked = await post(
        r.base,
        "/answer",
        { requestId: approval.requestId, side: "once", signature },
        r.token,
      );
      assert.equal(stillLocked.status, 423, "a locked vault refuses the approval");
      assert.match(((await stillLocked.json()) as { error?: string }).error ?? "", /vault is locked/);
      const other = await post(r.base, "/answer", { requestId: approval.requestId, side: "once", signature, credentialId: "x" }, r.token);
      assert.equal(other.status, 409, "only one of those offered");
      const denied = issue("a second one at the same time");
      assert.equal((await post(r.base, "/vault/unlock", { pin: "123456" }, r.token)).status, 200);
      const approved = await post(
        r.base,
        "/answer",
        { requestId: approval.requestId, side: "once", signature, credentialId: "b" },
        r.token,
      );
      assert.equal(approved.status, 200);
      assert.equal(picked.at(-1), "b", "the card the person picked");
      assert.equal(await answer, "once");

      const page2 = await pendingApprovals();
      const secondApproval = page2.events.filter((e) => e.kind === "approval").at(-1);
      assert.ok(secondApproval !== undefined && secondApproval.requestId !== approval.requestId);
      assert.equal(secondApproval.requiresVaultUnlock, true);
      const again = sign(null, Buffer.from(secondApproval.challenge ?? "", "utf8"), key.privateKey).toString("base64");
      const withoutPin = await post(r.base, "/answer", { requestId: secondApproval.requestId, side: "once", signature: again }, r.token);
      assert.equal(withoutPin.status, 423, "one PIN serves for one approval");
      assert.equal(((await withoutPin.json()) as { code?: string }).code, "vault_locked");
      const deny = await post(r.base, "/answer", { requestId: secondApproval.requestId, side: "no" }, r.token);
      assert.equal(deny.status, 200, "denying never needs the PIN");
      assert.equal(await denied, "no");
      const records = () => r.channel.events.since(0).filter((event) => event.kind === "notice");
      assert.equal(records().length, 0, "nothing is told until it happens");
      happened("b");
      await new Promise(setImmediate);
      assert.deepEqual(records().map((event) => event.kind === "notice" && [event.params?.["title"], event.params?.["asked"], event.params?.["logo"]]), Array(2).fill(["Other", 1, "data:image/png;base64,AA=="]), "an approved use stays in the chat too, with the one picked");
      const { type, site, accounts } = vault.use;
      const alone = r.channel.requestApproval("owner", {
        tool: "vault", args: { action: "fill", type: "card", requiresDeviceSignature: true }, reason: "card",
        vault: { ...vault, automatic: true, payment: "p1", used: Promise.resolve("a"), use: { type, site, accounts, purchase: { amount: 20, currency: "USD", shop: "Lamps" } } },
      });
      assert.equal(await alone, "once", "already allowed: told, not asked");
      await new Promise(setImmediate);
      const told = r.channel.events.since(0).at(-1);
      assert.ok(told?.kind === "notice");
      assert.deepEqual([told.code, told.params], ["vault.card", { title: "Visa", site: "example.com", shop: "Lamps", amount: 20, currency: "USD", payment: "p1" }]);
      const inHistory = async () => {
        const { messages } = (await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json()) as { messages: Array<{ id: number; params?: Record<string, unknown> }> };
        const { result, reason } = messages.find((message) => message.id === told.id)?.params ?? {};
        return [result, reason];
      };
      assert.equal(r.channel.settledPayment("p2", "paid"), false, "a payment nobody saw");
      assert.deepEqual(await inHistory(), [undefined, undefined]);
      assert.equal(r.channel.settledPayment("p1", "rejected", "Not enough funds"), true);
      assert.deepEqual(await inHistory(), ["rejected", "Not enough funds"]);
      assert.equal(r.channel.settledPayment("p1", "paid"), true);
      assert.deepEqual(await inHistory(), ["paid", undefined], "the last thing known counts");
      const live = r.channel.events.since(told.id).filter((event) => event.kind === "payment");
      assert.deepEqual(live.map((event) => event.kind === "payment" && [event.noticeId, event.result]), [[told.id, "rejected"], [told.id, "paid"]]);
    } finally {
      r.close();
    }
  }));
