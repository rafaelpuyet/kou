// Talking to the person and delegating: delivery, questions, reactions, the
// routine job and the vault — each with its own approval and isolation rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { allowTools, CARD_FIELDS, LOGIN_FIELDS, executor, fakePage, fakeSession, policyFor, runExecute, runVault, seedCard, seedLogin, sendRef, ungatedTools, untrustedPayload, vaultCtx, withDir, withVaultKey, type TranscriptMessage } from "../testing/toolkit.js";
import { NO_ANSWER_NOTE } from "./ask-user.js";
import { browserLaunchOptions, createBrowserTool, type BrowserSession } from "./browser/browser.js";
import { Policy } from "./policy.js";
import { withRunScope } from "./run-scope.js";
import { createSendMessageTool, type SendRef } from "./send-message.js";
import { defaultSessionId } from "../session/index.js";

describe("talking to the person", () => {
  it("send_message keeps call order, obeys silence, never repeats and keeps each run's target", () =>
    withDir("kou-send-", async (dir) => {
      const order: string[] = [];
      const ref: SendRef = { fn: async (t) => { await new Promise((r) => setTimeout(r, t === "one" ? 40 : 0)); order.push(t); }, used: false, silent: false };
      const tool = createSendMessageTool({ dataDir: dir, policy: policyFor(dir) }, ref);
      const first = await runExecute(tool, { kind: "message", bubbles: [{ text: "one" }, { text: "two" }] });
      const second = await runExecute(tool, { kind: "message", text: "another delivery" });
      assert.deepEqual(order, ["one", "two"]);
      assert.deepEqual(first, { delivered: true });
      assert.deepEqual(second, { delivered: false, reason: "send_message can only be called once per turn." });
      for (const token of ["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY"]) {
        const sent: string[] = [];
        const r = (await runExecute(createSendMessageTool({ dataDir: dir, policy: policyFor(dir) }, sendRef(sent)), { kind: "message", text: token })) as { delivered: boolean; silent: boolean };
        assert.deepEqual([r.delivered, r.silent, sent], [false, true, []], token);
      }
      const bare = (await runExecute(createSendMessageTool({ dataDir: dir, policy: policyFor(dir) }, { used: false, silent: false }), { kind: "message", text: "hola" })) as { note?: string };
      assert.match(String(bare.note), /delivery channel/);
      const toFallback: string[] = [];
      const fallback: SendRef = { fn: async (t) => { toFallback.push(t); }, used: false, silent: false };
      const scopedTool = createSendMessageTool({ dataDir: dir, policy: policyFor(dir) }, fallback);
      const toUser: string[] = [];
      const routine = sendRef([]);
      await Promise.all([
        withRunScope({ sendRef: sendRef(toUser) }, () => runExecute(scopedTool, { kind: "message", text: "para el usuario" })),
        withRunScope({ sendRef: routine }, async () => { await new Promise((r) => setTimeout(r, 10)); await runExecute(scopedTool, { kind: "message", text: "[SILENT]" }); }),
      ]);
      await runExecute(scopedTool, { kind: "message", text: "sin scope" });
      assert.deepEqual([toUser, routine.used, routine.silent, fallback.used, toFallback], [["para el usuario"], false, true, true, ["sin scope"]]);
    }));

  it("clarify asks through the run scope, reports no answer and respects the policy", () =>
    withDir("kou-ask-", async (dir) => {
      const policy = new Policy({ dataDir: dir, toolRules: { clarify: "deny" } });
      await assert.rejects(runExecute(allowTools(dir, { policy })["clarify"], { questions: [{ question: "x?" }] }), /policy deny \(clarify\)/);
      const asked: string[][] = [];
      const answered = (await runExecute(allowTools(dir, { askRef: { fn: async (q) => { asked.push([q.question, ...(q.options ?? [])]); return { status: "answered" as const, answer: "archive" }; } } })["clarify"], { questions: [{ question: "Delete or archive?", options: ["delete", "archive"] }] })) as { answer: string; options: string[] };
      assert.deepEqual([answered.answer, answered.options, asked], ["archive", ["delete", "archive"], [["Delete or archive?", "delete", "archive"]]]);
      const quiet = allowTools(dir, { askRef: { fn: async () => ({ status: "no-answer", note: NO_ANSWER_NOTE }) } });
      for (const [tools, status, explanation] of [
        [quiet, "no-answer", /did not answer within the time limit/],
        [allowTools(dir), "no-person", /No one is available to answer/],
      ] as const) {
        const result = (await runExecute(tools["clarify"], { questions: [{ question: "Delete or archive?" }] })) as { status: string; note: string };
        assert.equal(result.status, status);
        assert.match(result.note, explanation);
        assert.match(result.note, /requires the person's decision or consent pending/);
      }
      const toRun: string[] = [];
      const scoped = allowTools(dir, { askRef: { fn: async () => { toRun.push("context"); return { status: "answered" as const, answer: "context" }; } } });
      const winner = (await withRunScope({ sendRef: { used: false, silent: false }, askRef: { fn: async () => { toRun.push("run"); return { status: "answered" as const, answer: "run" }; } } }, () => runExecute(scoped["clarify"], { questions: [{ question: "which?" }] }))) as { answer: string };
      assert.deepEqual([winner.answer, toRun], ["run", ["run"]]);
    }));

  it("routine runs through the registry with its prompt and silent bracket", () =>
    withDir("kou-routine-", async (dir) => {
      let seen = "";
      const run = executor(ungatedTools(dir, { workdirRoot: dir, routineExecute: async (_job, message) => { seen = `${message.includes("[SILENT]") ? "silent" : "no"}|${message.includes("no earlier message with the user]") ? "bracketed" : "bare"}`; return "executed!"; } })["routine"]);
      await run({ action: "create", name: "j1", schedule: { kind: "interval", ms: 60_000 }, prompt: "check things", sessionId: defaultSessionId(dir) }, {});
      assert.deepEqual([((await run({ action: "run", name: "j1" }, {})) as { output: string }).output, seen], ["executed!", "silent|bracketed"]);
    }));
});

describe("browser and vault", () => {
  it("keeps the browser launch environment and writes the screenshot to disk", () =>
    withDir("kou-shot-", async (dir) => {
      const defaults = browserLaunchOptions({});
      const env = browserLaunchOptions({ KOU_BROWSER_ARGS: "--foo --bar", KOU_BROWSER_CHANNEL: "chrome", KOU_BROWSER_EXECUTABLE: "/usr/bin/chrome", KOU_BROWSER_CDP: "http://127.0.0.1:9222", KOU_BROWSER_PROFILE_DIR: "/tmp/kou-profile" });
      const profile = browserLaunchOptions({}, "/srv/kou");
      const session = { screenshot: async () => ({ buffer: Buffer.from("PNGDATA"), bytes: 7 }) } as unknown as BrowserSession;
      const out = untrustedPayload(await runExecute(createBrowserTool({ dataDir: dir, ungated: true } as never, session), { action: "shot" })) as { bytes: number; path: string; dataUrl?: unknown };
      assert.deepEqual([defaults.args, defaults.channel, env.args, env.channel, env.executablePath, env.cdpEndpoint], [["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled"], undefined, ["--foo", "--bar"], "chrome", "/usr/bin/chrome", "http://127.0.0.1:9222"]);
      assert.equal(defaults.profileDir.replaceAll("\\", "/").endsWith("data/browser-profile"), true);
      assert.equal(profile.profileDir.replaceAll("\\", "/"), "/srv/kou/browser-profile");
      assert.equal(env.profileDir, "/tmp/kou-profile");
      assert.deepEqual([out.bytes, out.dataUrl, existsSync(out.path), await readFile(out.path, "utf-8")], [7, undefined, true, "PNGDATA"]);
    }));

  it("fills a vault credential only on an authorized domain and never exposes a secret", () =>
    withVaultKey(() => withDir("kou-vault-", async (dir) => {
      const id = await seedLogin(dir);
      await seedCard(dir);
      const once = async () => "once" as const;
      const listed = await runVault(vaultCtx(dir, async () => assert.fail("list must not ask")), fakeSession("https://google.com"), { action: "list" });
      const elsewhere = await runVault(vaultCtx(dir), fakeSession("https://example.org"), { action: "list" });
      const filled = await runVault(vaultCtx(dir, once), fakeSession("https://accounts.google.com/signin"), { action: "fill", credentialId: id });
      assert.deepEqual([(listed["credentials"] as Array<Record<string, string>>).map((c) => [c["type"], c["title"]]), /s3cret|google\.com|4111111111111111/.test(JSON.stringify(elsewhere))], [[["login", "Personal"], ["card", "Visa"]], false]);
      assert.deepEqual([(listed["credentials"] as Array<Record<string, unknown>>).map((c) => c["usableHere"]), listed["page"]], [[true, true], "google.com"]);
      assert.deepEqual([filled["status"], filled["filled"], filled["missing"], JSON.stringify(filled).includes("s3cret")], ["filled", ["identifier", "password"], [], false]);
      assert.deepEqual([(await runVault(vaultCtx(dir, once), fakeSession("https://google.com", []), { action: "fill", credentialId: id }))["error"], (await runVault(vaultCtx(dir, once), fakeSession("https://evil.com/login"), { action: "fill", credentialId: id }))["error"]], ["no login fields on this page; open the page that asks for them and call fill again", "domain mismatch: credential is not authorized for evil.com"]);
      const leaked = await runVault(vaultCtx(dir, once), fakeSession("https://evil.com/login"), { action: "fill", credentialId: id });
      assert.equal(JSON.stringify(leaked).includes("google.com"), false, "a mismatch never reveals the stored domain");
      const shared = await seedLogin(dir, "victim.github.io");
      const uk = await seedLogin(dir, "shop.co.uk");
      assert.equal((await runVault(vaultCtx(dir, once), fakeSession("https://evil.github.io/login"), { action: "fill", credentialId: shared }))["error"], "domain mismatch: credential is not authorized for evil.github.io");
      assert.equal((await runVault(vaultCtx(dir, once), fakeSession("https://victim.github.io/login"), { action: "fill", credentialId: shared }))["status"], "filled");
      assert.equal((await runVault(vaultCtx(dir, once), fakeSession("https://bank.co.uk/login"), { action: "fill", credentialId: uk }))["error"], "domain mismatch: credential is not authorized for bank.co.uk");
      await assert.rejects(runVault(vaultCtx(dir, once), fakeSession("https://google.com"), { action: "fill" }), /requires credentialId/);
    })));

  it("fills on the calling session's page, the same one the browser tool drives", () =>
    withVaultKey(() => withDir("kou-vault-", async (dir) => {
      const id = await seedLogin(dir, "example.test");
      const calls: string[] = [];
      const session = {
        ranCode: () => false,
        visited: () => [],
        openUrl: (key?: string) => (key === "chat-1" ? "https://example.test/login" : "about:blank"),
        getPage: async (key?: string) => {
          calls.push(`page:${key ?? ""}`);
          return fakePage(LOGIN_FIELDS, "https://example.test/login");
        },
        registerProtection: (_fields: unknown, values: Array<{ fieldType: string }>, _page: unknown, site: string) => {
          calls.push(`protect:${site}:${values.map((item) => item.fieldType).join()}`);
        },
      } as unknown as BrowserSession;
      const once = async () => "once" as const;
      const filled = await withRunScope(
        { sendRef: { used: false, silent: false }, sessionId: "chat-1" },
        () => runVault(vaultCtx(dir, once), session, { action: "fill", credentialId: id }),
      );
      assert.deepEqual(filled["status"], "filled");
      const other = await withRunScope(
        { sendRef: { used: false, silent: false }, sessionId: "chat-2" },
        () => runVault(vaultCtx(dir, once), session, { action: "fill", credentialId: id }),
      );
      assert.match(String(other["error"]), /no site is open/);
      assert.deepEqual(calls, ["page:chat-1", "protect:example.test:identifier,password"], "vault reads and fills the run's own tab");
    })));

  it("asks manual approval for every vault fill and denies it without a valid answer", () =>
    withVaultKey(() => withDir("kou-vault-", async (dir) => {
      const card = await seedCard(dir);
      const login = await seedLogin(dir);
      const requests: Array<{ args: unknown; reason: string; shown?: unknown }> = [];
      const approve = async (req: { args: unknown; reason: string; shown?: unknown }) => { requests.push({ args: req.args, reason: req.reason, shown: req.shown }); return "once" as const; };
      const out = await runVault(vaultCtx(dir, approve), fakeSession("https://google.com", CARD_FIELDS), { action: "fill", credentialId: card, purchase: { amount: 20, currency: "USD" } });
      assert.deepEqual([out["status"], out["filled"], JSON.stringify(out).includes("4111111111111111")], ["filled", ["card-number", "card-expiry", "card-cvv"], false]);
      const loginOut = await runVault(vaultCtx(dir, approve), fakeSession("https://google.com", LOGIN_FIELDS), { action: "fill", credentialId: login });
      assert.equal(loginOut["status"], "filled");
      assert.deepEqual(requests, [
        { args: { action: "fill", type: "card", credentialId: card, requiresDeviceSignature: true, site: "google.com", amount: 20, currency: "USD" }, reason: "card payment requires manual approval", shown: { title: "Visa", site: "google.com" } },
        { args: { action: "fill", type: "login", credentialId: login }, reason: "filling a saved credential requires manual approval", shown: { title: "Personal", site: "google.com" } },
      ], "every fill asks approval, says which credential and where, and the card asks for the device signature");
      await assert.rejects(runVault(vaultCtx(dir, async () => "no"), fakeSession("https://google.com", CARD_FIELDS), { action: "fill", credentialId: card, purchase: { amount: 20, currency: "USD" } }), /approval denied/);
      await assert.rejects(runVault(vaultCtx(dir, async () => "no"), fakeSession("https://google.com", LOGIN_FIELDS), { action: "fill", credentialId: login }), /approval denied/);
      await assert.rejects(runVault(vaultCtx(dir), fakeSession("https://google.com", LOGIN_FIELDS), { action: "fill", credentialId: login }), /No approver was available/);
    })));
});
