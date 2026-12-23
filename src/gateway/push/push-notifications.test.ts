import { it } from "node:test";
import { sign } from "node:crypto";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { until, withDir } from "../../testing/toolkit.js";
import { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type { BrowserSession } from "../../tools/browser/browser.js";
import { ensureSessions, resolveSessionId } from "../../session/index.js";
import { auth, deviceKey, enableNotifications, post, relayStub, rig } from "../push-test-helpers.js";

it("notifies approvals and questions with safe extras and their resolution", () =>
  withDir("kou-push-notify-interventions-", async (dir) => {
    const relay = await relayStub();
    const key = deviceKey();
    const r = await rig(dir, {
      dataDir: dir,
      relayUrl: relay.url,
      approvalTimeout: 4000,
      publicKey: key.raw,
      sessionName: (id) => ({ "session-a": "Approvals", "session-b": "Questions" } as Record<string, string>)[id],
    });
    try {
      const note = await enableNotifications(r, relay);

      const approvalPromise = r.channel.requestApproval(
        "owner",
        {
          tool: "exec",
          args: { cmd: "rm -rf build", token: "topsecret", requiresDeviceSignature: true },
          reason: "deletes",
        },
        undefined,
        "session-a",
      );
      await until(() => note.wakes().length >= 1);
      const approvalPush = note.payloads()[0];
      const approvalEvent = r.channel.events.since(0).find((event) => event.kind === "approval");
      assert.ok(approvalEvent?.kind === "approval");
      assert.equal(approvalPush?.["kind"], "approval");
      assert.equal(approvalPush?.["sessionId"], "session-a");
      assert.equal(approvalPush?.["sessionName"], "Approvals");
      assert.equal(approvalPush?.["requestId"], approvalEvent.requestId);
      assert.equal(approvalPush?.["expiresAt"], approvalEvent.expiresAt);
      assert.equal(approvalPush?.["requiresSignature"], true);
      assert.equal(approvalPush?.["body"], "exec: deletes");
      assert.equal(approvalPush?.["args"], undefined);
      assert.equal(approvalPush?.["recovery"], undefined);
      assert.equal(approvalPush?.["challenge"], undefined);
      const approvalPayload = JSON.stringify(approvalPush);
      assert.equal(approvalPayload.includes("rm -rf"), false);
      assert.equal(approvalPayload.includes("topsecret"), false);
      assert.equal(approvalPayload.includes(approvalEvent.challenge ?? "\u0000"), false);

      const signature = sign(
        null,
        Buffer.from(approvalEvent.challenge ?? "", "utf8"),
        key.privateKey,
      ).toString("base64");
      assert.equal(
        (
          await post(
            r.base,
            "/answer",
            { requestId: approvalEvent.requestId, side: "once", signature },
            r.token,
          )
        ).status,
        200,
      );
      assert.equal(await approvalPromise, "once");
      await until(() => note.wakes().length >= 2);
      const approvalDone = note.payloads()[1];
      assert.equal(approvalDone?.["kind"], "approval-done");
      assert.equal(approvalDone?.["sessionId"], "session-a");
      assert.equal(approvalDone?.["requestId"], approvalEvent.requestId);
      assert.equal(approvalDone?.["side"], "once");
      assert.equal(typeof approvalDone?.["body"], "string");
      assert.ok(String(approvalDone?.["body"]).length > 0);

      const asked = r.channel.ask(
        { question: "Where should I save it?", options: ["Inbox", "Archive"] },
        undefined,
        "session-b",
      );
      await until(() => note.wakes().length >= 3);
      const questionPush = note.payloads()[2];
      const questionEvent = r.channel.events.since(0).find((event) => event.kind === "question");
      assert.ok(questionEvent?.kind === "question");
      assert.equal(questionPush?.["kind"], "question");
      assert.equal(questionPush?.["sessionId"], "session-b");
      assert.equal(questionPush?.["sessionName"], "Questions");
      assert.equal(questionPush?.["body"], "Where should I save it?");
      assert.equal(questionPush?.["expiresAt"], questionEvent.expiresAt);
      assert.equal(questionPush?.["options"], undefined);
      assert.equal(JSON.stringify(questionPush).includes("Inbox"), false);
      assert.equal(JSON.stringify(questionPush).includes("Archive"), false);

      assert.equal(
        (await post(r.base, "/answer", { id: questionEvent.id, answer: "Inbox" }, r.token))
          .status,
        200,
      );
      assert.equal((await asked).status, "pending");
      await until(() => note.wakes().length >= 4);
      const questionDone = note.payloads()[3];
      assert.equal(questionDone?.["kind"], "question-done");
      assert.equal(questionDone?.["sessionId"], "session-b");
      assert.equal(questionDone?.["questionId"], questionEvent.id);
      assert.equal(questionDone?.["expired"], false);
      assert.equal(typeof questionDone?.["body"], "string");
      assert.ok(String(questionDone?.["body"]).length > 0);
    } finally {
      r.close();
      relay.close();
    }
  }));
it("expires approvals while questions stay open until cancellation", () =>
  withDir("kou-push-notify-expired-", async (dir) => {
    const relay = await relayStub();
    const r = await rig(dir, {
      dataDir: dir,
      relayUrl: relay.url,
      approvalTimeout: 40,
    });
    try {
      const note = await enableNotifications(r, relay);
      const pending = r.channel.requestApproval("owner", {
        tool: "exec",
        args: { cmd: "ls" },
        reason: "lists",
      });
      assert.equal(await pending, "expired");
      await until(() => note.wakes().length >= 2);
      const approvalDone = note.payloads().find((payload) => payload["kind"] === "approval-done");
      assert.equal(approvalDone?.["side"], "expired");
      assert.match(String(approvalDone?.["body"]), /expired/i);
      assert.equal(typeof approvalDone?.["requestId"], "string");

      const question = await r.channel.ask({ question: "Still there?" });
      assert.ok(question.status === "pending");
      await post(r.base, "/answer", { id: question.id, cancel: true }, r.token);
      await until(() => note.wakes().length >= 4);
      const questionDone = note.payloads().find((payload) => payload["kind"] === "question-done");
      assert.equal(questionDone?.["expired"], false);
      assert.equal(typeof questionDone?.["questionId"], "number");
      assert.match(String(questionDone?.["body"]), /cancelled/i);
    } finally {
      r.close();
      relay.close();
    }
  }));
it("routes notifications by session and stops waking revoked devices", () =>
  withDir("kou-push-notify-routing-", async (dir) => {
    const relay = await relayStub();
    const r = await rig(dir, {
      dataDir: dir,
      relayUrl: relay.url,
      sessionName: (id) =>
        ({
          "s-msg": "Work",
          "s-bubble": "Bubbles",
          "s-view": "Reports",
          "s-hand": "Handoff",
          "s-call": "Calls",
        } as Record<string, string>)[id],
    });
    try {
      const note = await enableNotifications(r, relay);

      const baseline = note.wakes().length;
      await r.channel.send({
        user: "owner",
        channel: "push",
        text: "hello",
        sessionId: "s-msg",
      });
      await until(() => note.wakes().length >= baseline + 1);
      const messagePush = note.payloads().at(-1);
      assert.deepEqual(
        [messagePush?.["kind"], messagePush?.["sessionId"], messagePush?.["sessionName"], messagePush?.["body"]],
        ["message", "s-msg", "Work", "hello"],
      );

      const delivered = await r.channel.sendBubbles({
        user: "owner",
        channel: "push",
        text: "",
        sessionId: "s-bubble",
        bubbles: [{ text: "one" }, { text: "two" }],
      });
      assert.equal(delivered, "delivered");
      await until(() => note.wakes().length >= baseline + 3);
      const bubbles = note.payloads().slice(-2);
      assert.deepEqual(
        bubbles.map((payload) => [payload["kind"], payload["sessionId"]]).sort(),
        [
          ["message", "s-bubble"],
          ["message", "s-bubble"],
        ],
      );
      assert.deepEqual(
        bubbles.map((payload) => payload["body"]).sort(),
        ["one", "two"],
      );

      const photo = join(dir, "beach.png");
      writeFileSync(photo, "png");
      const beforePhoto = note.wakes().length;
      await r.channel.sendBubbles({
        user: "owner",
        channel: "push",
        text: "",
        sessionId: "s-bubble",
        bubbles: [{ text: "", media: [photo] }],
      });
      await until(() => note.wakes().length >= beforePhoto + 1);
      const photoPush = note.payloads().at(-1);
      const media = photoPush?.["media"] as { path: string; mime: string; count: number; caption: boolean } | undefined;
      assert.equal(photoPush?.["body"], "beach.png");
      assert.deepEqual([media?.mime, media?.count, media?.caption], ["image/png", 1, false]);
      const shown = await fetch(`${r.base}/media?path=${encodeURIComponent(media?.path ?? "")}`, { headers: auth(r.token) });
      assert.equal(await shown.text(), "png", "the phone can fetch the photo it was told about");

      const beforeView = note.wakes().length;
      r.channel.showView({
        sessionId: "s-view",
        title: "  Weekly report  ",
        code: "<p>ok</p>",
        format: "html",
      });
      await until(() => note.wakes().length >= beforeView + 1);
      const viewEvent = r.channel.events.since(0).find((event) => event.kind === "view");
      const viewPush = note.payloads().find((payload) => payload["kind"] === "view");
      assert.ok(viewEvent?.kind === "view");
      assert.deepEqual(
        [viewPush?.["kind"], viewPush?.["sessionId"], viewPush?.["sessionName"], viewPush?.["body"], viewPush?.["eventId"]],
        ["view", "s-view", "Reports", "Weekly report", viewEvent.id],
      );
      const beforeBlankView = note.wakes().length;
      r.channel.showView({ sessionId: "s-view", title: "   ", code: "<svg></svg>", format: "svg" });
      await until(() => note.wakes().length >= beforeBlankView + 1);
      assert.equal(note.payloads().at(-1)?.["body"], "View");

      const hub = new BrowserHandoffHub({} as unknown as BrowserSession);
      r.channel.configureBrowserHandoff(hub);
      const handoff = hub.request("Link WhatsApp with the QR", "s-hand");
      await until(() => note.payloads().some((payload) => payload["kind"] === "handoff"));
      const opened = note.payloads().find((payload) => payload["kind"] === "handoff");
      assert.equal(opened?.["sessionId"], "s-hand");
      assert.equal(opened?.["body"], "Link WhatsApp with the QR");
      assert.equal(typeof opened?.["handoffId"], "string");
      assert.equal(typeof opened?.["expiresAt"], "number");
      hub.cancelActive();
      assert.deepEqual(await handoff, { status: "cancelled" });
      await until(() => note.payloads().some((payload) => payload["kind"] === "handoff-done"));
      const closed = note.payloads().find((payload) => payload["kind"] === "handoff-done");
      assert.equal(closed?.["sessionId"], "s-hand");
      assert.equal(closed?.["handoffId"], opened?.["handoffId"]);
      assert.equal(closed?.["status"], "cancelled");

      r.channel.configureCall({
        turn: async () => "",
        speak: async () => new Uint8Array([82, 73, 70, 70]),
      });
      const controller = new AbortController();
      const ringing = r.channel.ring(
        "Check the order",
        undefined,
        "agent",
        controller.signal,
        undefined,
        "s-call",
      );
      await until(() => note.payloads().some((payload) => payload["kind"] === "call-request"));
      const callRequest = note.payloads().find((payload) => payload["kind"] === "call-request");
      assert.equal(callRequest?.["sessionId"], "s-call");
      assert.equal(callRequest?.["reason"], "Check the order");
      assert.equal(typeof callRequest?.["callId"], "string");
      const callNotice = r.channel.events.since(0).find((event) => event.kind === "notice" && event.code === "call.started");
      assert.ok(callNotice?.kind === "notice");
      assert.deepEqual(
        [callNotice.params?.origin, callNotice.params?.initiatorTitle],
        ["Kou", "Kou"],
        "the call notice carries the readable origin",
      );
      controller.abort();
      assert.equal((await ringing).answered, false);
      await until(() => note.payloads().some((payload) => payload["kind"] === "call-request-done"));
      const callDone = note.payloads().find((payload) => payload["kind"] === "call-request-done");
      assert.equal(callDone?.["sessionId"], "s-call");
      assert.equal(callDone?.["callId"], callRequest?.["callId"]);
    } finally {
      r.close();
      relay.close();
    }
  }));
it("shares what was read: other devices drop the count and the notice, and a chat on screen never notifies", () =>
  withDir("kou-push-read-", async (dir) => {
    ensureSessions(dir);
    const relay = await relayStub();
    const r = await rig(dir, { dataDir: dir, relayUrl: relay.url, resolveSession: (id) => resolveSessionId(dir, id) });
    r.channel.receive(async () => undefined);
    const say = (text: string) => r.channel.send({ user: "owner", channel: "push", text, sessionId: "kou" });
    const unread = async () => {
      const body = await (await fetch(`${r.base}/sessions`, { headers: auth(r.token) })).json() as { sessions: Array<{ unread?: number }> };
      return body.sessions[0]?.unread;
    };
    const read = async (through: number) => (await post(r.base, "/sessions/read", { id: "kou", through }, r.token)).json();
    try {
      const note = await enableNotifications(r, relay);
      await say("first");
      await until(() => note.wakes().length === 1);
      assert.equal(await unread(), undefined, "a session nobody marked leaves the count to each client");

      const first = r.channel.events.cursor();
      assert.deepEqual(await read(first), { unread: 0 });
      await until(() => note.wakes().length === 2);
      const withdrawn = note.payloads()[1];
      assert.deepEqual([withdrawn?.["kind"], withdrawn?.["sessionId"], withdrawn?.["through"]], ["read", "kou", first]);

      await say("second");
      assert.equal(await unread(), 1);
      assert.deepEqual(await read(first), { unread: 1 }, "an older mark never moves the shared one back");
      assert.deepEqual(await read(r.channel.events.cursor()), { unread: 0 });
      assert.equal(await unread(), 0);

      await say("third");
      assert.equal((await post(r.base, "/message", { text: "reply", sessionId: "kou" }, r.token)).status, 202);
      assert.equal(await unread(), 0, "writing in the chat reads it");
      const marks = r.channel.events.since(0).filter((event) => event.kind === "read").length;
      await read(r.channel.events.cursor());
      assert.equal(r.channel.events.since(0).filter((event) => event.kind === "read").length, marks, "nothing new, no event");

      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(note.wakes().length, 2, "messages read at once never reach the phone");
      assert.equal((await post(r.base, "/sessions/read", { id: "missing", through: 1 }, r.token)).status, 404);
      assert.equal((await post(r.base, "/sessions/read", { id: "kou", through: -1 }, r.token)).status, 400);
    } finally {
      r.close();
      relay.close();
    }
  }));
