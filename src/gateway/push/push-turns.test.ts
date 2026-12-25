import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { until, withDir, withEnv } from "../../testing/toolkit.js";
import { EventQueue, type PushEvent } from "./queue.js";
import { Gateway } from "../index.js";
import { auth, post, rig, silent } from "../push-test-helpers.js";

it("publishes a persisted start and terminal status for successful, failed and interrupted turns", () =>
  withEnv({ KOU_TURN_INACTIVITY_MS: "500" }, () => withDir("kou-push-turns-", async (dir) => {
    const r = await rig(dir);
    const entered: string[] = [];
    const latePhases: Array<() => void> = [];
    const gateway = new Gateway({
      channels: [r.channel],
      metricsDir: dir,
      handle: async (request, ctx) => {
        entered.push(request);
        latePhases.push(() => ctx.onPhase?.("tool", "read"));
        if (request === "ok") return "";
        if (request === "provider") {
          ctx.onProgress?.({ tool: "read", detail: "notes.md" });
          throw new Error("provider returned 502");
        }
        return new Promise<string>(() => {});
      },
    });
    try {
      const incoming = (request: string) => gateway.incoming({ id: "message", channel: "push", user: "owner", text: request });
      await incoming("ok");
      await assert.rejects(incoming("provider"), /provider returned 502/);
      const cut = assert.rejects(incoming("cut"), /interrupted by a new message/);
      await until(() => entered.includes("cut"));
      await incoming("ok");
      await cut;
      await assert.rejects(incoming("idle"), /no activity/);
      const shutdown = assert.rejects(incoming("shutdown"), /interrupted by server shutdown/);
      await until(() => entered.includes("shutdown"));
      gateway.close();
      gateway.abortInProgress();
      await shutdown;
      await gateway.drain();
      for (const report of latePhases) report();

      const pending = await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) });
      const { events } = await pending.json() as { events: PushEvent[] };
      assert.deepEqual(events, new EventQueue(join(dir, "queue.json")).since(0), "the phone sees the persisted log");
      assert.ok(events.some((event) => event.kind === "progress" && event.tool === "read" && event.detail === "notes.md"));
      const statuses = events.filter((event) => event.kind === "turn-status");
      const starts = statuses.filter((event) => event.state === "started");
      assert.equal(new Set(starts.map((event) => event.turnId)).size, 6, "each turn gets a fresh ID");
      const metrics = readFileSync(join(dir, "metrics.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(metrics.map(({ turnId, reason }) => [turnId, reason]), starts.map(({ turnId }, index) =>
        [turnId, ["silent", "failed", "interrupted", "silent", "failed", "interrupted"][index]]));
      assert.equal(statuses.length, 12, "each turn closes exactly once");
      assert.ok(starts.every((event) => event.phase === "thinking"));
      assert.deepEqual(starts.map(({ turnId }) => statuses.filter((event) => event.turnId === turnId).map((event) =>
        event.state === "failed" ? event.reason : event.state,
      )), [
        ["started", "done"], ["started", "provider returned 502"], ["started", "interrupted"],
        ["started", "done"], ["started", "No activity for less than a second"], ["started", "Turn interrupted by server shutdown"],
      ]);
    } finally {
      r.close();
    }
  })));
it("reports a failed turn as a structured error the phone can act on, with the provider's short reason", () =>
  withDir("kou-push-error-", async (dir) => {
    const r = await rig(dir);
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async () => {
        throw new Error(
          "llm error: Cannot connect to API: Connect Timeout Error (attempted addresses: 104.18.11.66:443, timeout: 10000ms)",
        );
      },
    });
    try {
      await assert.rejects(
        gateway.incoming({ id: "m", channel: "push", user: "owner", text: "hola" }),
        /Cannot connect to API/,
      );
      await until(() => r.channel.events.since(0).some((event) => event.kind === "error"));
      const events = r.channel.events.since(0);
      assert.equal(
        events.some((event) => event.kind === "notice"),
        false,
        "the failure is not delivered as a chat bubble",
      );
      const failure = events.find((event) => event.kind === "error");
      assert.ok(failure !== undefined);
      assert.deepEqual(
        { kind: failure.kind, code: failure.code, retryable: failure.retryable, actions: failure.actions },
        { kind: "error", code: "timeout", retryable: true, actions: ["retry", "model"] },
      );
      assert.match(failure.message, /^llm error: Cannot connect to API: Connect Timeout Error/, "the provider's short reason is shown");
      assert.ok(failure.message.length <= 135);
      assert.doesNotMatch(failure.message, /[\r\n]|\/retry|\/model|at .+:\d+:\d+/, "one line, no commands or stack");

      const pending = await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) });
      const phone = await pending.json() as { events: Array<{ kind: string; message?: string; code?: string }> };
      assert.deepEqual(phone.events.filter((event) => event.kind === "error").map(({ code, message }) => [code, message]),
        [["timeout", failure.message]], "the phone reads the same event");

      const history = await fetch(`${r.base}/history`, { headers: auth(r.token) });
      const { messages } = await history.json() as {
        messages: Array<{ kind: string; text: string; code?: string; retryable?: boolean; actions?: string[] }>;
      };
      const card = messages.find((message) => message.kind === "error");
      assert.deepEqual(
        { text: card?.text, code: card?.code, retryable: card?.retryable, actions: card?.actions },
        { text: failure.message, code: "timeout", retryable: true, actions: ["retry", "model"] },
        "reopening the app still shows the card with its buttons",
      );
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
  }));
it("retries a failed turn in place without duplicating the user message", () =>
  withDir("kou-push-retry-", async (dir) => {
    const r = await rig(dir);
    const seen: string[] = [];
    let attempt = 0;
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (text) => {
        seen.push(text);
        attempt += 1;
        if (attempt === 1) throw new Error("provider returned 502 Bad Gateway");
        await r.channel.send({ user: "owner", channel: "push", text: "listo" });
        return "";
      },
    });
    try {
      r.channel.receive(async (incoming) => { await gateway.incoming(incoming); });
      const nothing = await post(r.base, "/retry", {}, r.token);
      assert.equal(nothing.status, 404, "there is nothing to retry before a user message");
      await nothing.json();

      assert.equal((await post(r.base, "/message", { text: "run this task" }, r.token)).status, 202);
      await until(() => r.channel.events.since(0).some((event) => event.kind === "error"));
      const events = r.channel.events.since(0);
      const user = events.find((event) => event.kind === "user");
      const failure = events.find((event) => event.kind === "error");
      assert.ok(user !== undefined && failure !== undefined);
      assert.deepEqual(
        { code: failure.code, retryable: failure.retryable, userMessageId: failure.userMessageId },
        { code: "server", retryable: true, userMessageId: user.id },
        "a 5xx provider failure is a retryable server error tied to its user message",
      );

      const unknown = await post(r.base, "/retry", { userMessageId: 99999 }, r.token);
      assert.equal(unknown.status, 404, "an unknown message is not a retry target");
      await unknown.json();

      const retried = await post(r.base, "/retry", { userMessageId: user.id }, r.token);
      assert.equal(retried.status, 202);
      await retried.json();
      await until(() => seen.length === 2 && r.channel.events.since(0).some((event) => event.kind === "message"));
      await gateway.drain();
      assert.equal(seen.length, 2);
      assert.equal(seen[0], seen[1], "the same text and message id run again");
      assert.match(seen[0] ?? "", /\[msg:1\] run this task$/);

      const after = r.channel.events.since(0);
      assert.equal(after.filter((event) => event.kind === "user").length, 1, "no second user bubble");
      const retry = after.find((event) => event.kind === "retry");
      assert.deepEqual(
        { kind: retry?.kind, userMessageId: retry?.userMessageId, errorId: retry?.errorId },
        { kind: "retry", userMessageId: user.id, errorId: failure.id },
      );

      const history = await fetch(`${r.base}/history`, { headers: auth(r.token) });
      const { messages } = await history.json() as {
        messages: Array<{ kind: string; text: string; code?: string; userMessageId?: number }>;
      };
      assert.deepEqual(messages.filter((m) => m.kind === "user").map((m) => m.text), ["run this task"]);
      assert.equal(messages.some((m) => m.kind === "error"), false, "the replaced card disappears on reopen");
      assert.ok(messages.some((m) => m.kind === "message" && m.text === "listo"));

      const latest = await post(r.base, "/retry", {}, r.token);
      assert.equal(latest.status, 202, "without an id it retries the latest user message");
      await latest.json();
      await until(() => seen.length === 3);
      await gateway.drain();
      assert.equal(r.channel.events.since(0).filter((event) => event.kind === "user").length, 1);
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
  }));
it("never re-dispatches a retired draft approval through push retry", () =>
  withDir("kou-push-retry-draft-", async (dir) => {
    const r = await rig(dir);
    const seen: string[] = [];
    r.channel.receive(async (incoming) => { seen.push(incoming.text); });
    try {
      r.channel.events.push({ kind: "user", text: "run this task" });
      const marked = r.channel.events.push({
        kind: "user",
        text: "[draft approved] d-00000000-0000-4000-8000-000000000000\n\nSend it",
      });
      const explicit = await post(r.base, "/retry", { userMessageId: marked.id }, r.token);
      assert.equal(explicit.status, 409, "an explicit retry of a retired draft approval is refused");
      await explicit.json();
      assert.deepEqual(seen, [], "the retired approval is never dispatched");

      const legacy = r.channel.events.push({
        kind: "user", text: "stored draft approval", approvedDraftId: "d-00000000-0000-4000-8000-000000000001",
      });
      const flagged = await post(r.base, "/retry", { userMessageId: legacy.id }, r.token);
      assert.equal(flagged.status, 409);
      await flagged.json();
      assert.deepEqual(seen, []);

      const latest = await post(r.base, "/retry", {}, r.token);
      assert.equal(latest.status, 202, "a legacy approval is skipped when no id is sent");
      await latest.json();
      await until(() => seen.length === 1);
      assert.deepEqual(seen, ["run this task"]);
      assert.equal(
        r.channel.events.since(0).some(
          (event) =>
            event.kind === "retry" && (event.userMessageId === marked.id || event.userMessageId === legacy.id),
        ),
        false,
      );

      const posted = await post(r.base, "/message", { text: marked.text }, r.token);
      assert.equal(posted.status, 202);
      await posted.json();
      await until(() => seen.length === 2);
      const quoted = r.channel.events.since(legacy.id).find(event => event.kind === "user");
      assert.ok(quoted);
      const retry = await post(r.base, "/retry", { userMessageId: quoted.id }, r.token);
      assert.equal(retry.status, 202);
      await retry.json();
      await until(() => seen.length === 3);
      assert.deepEqual(seen, ["run this task", marked.text, marked.text]);
    } finally {
      r.close();
    }
  }));
it("keeps internal turns out of the chat progress and turn-status stream while normal turns still publish", () =>
  withDir("kou-push-internal-", async (dir) => {
    const r = await rig(dir);
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (text, ctx) => {
        ctx.onProgress?.({ tool: "read", detail: "notes.md" });
        ctx.onPhase?.("tool", "read");
        if (text === "fail") throw new Error("internal failure");
        await ctx.deliver?.(`done:${text}`);
        return `done:${text}`;
      },
    });
    try {
      for (const name of ["routine_notification", "approval", "todo_followup", "delegate_task"]) {
        await gateway.incoming({ id: `internal-${name}`, channel: "push", user: "owner", text: "internal", name });
      }
      await assert.rejects(
        gateway.incoming({ id: "internal-fail", channel: "push", user: "owner", text: "fail", name: "routine_notification" }),
        /internal failure/,
      );
      const internal = r.channel.events.since(0);
      assert.deepEqual(
        internal.filter((event) => event.kind === "progress" || event.kind === "turn-status"),
        [],
        "internal turns publish neither tool progress nor turn status",
      );
      assert.ok(internal.some((event) => event.kind === "message" && event.text === "done:internal"),
        "an internal turn still delivers its final message");

      await gateway.incoming({ id: "normal", channel: "push", user: "owner", text: "normal" });
      const normal = r.channel.events.since(0);
      assert.ok(normal.some((event) => event.kind === "progress" && event.tool === "read" && event.detail === "notes.md"));
      assert.ok(normal.some((event) => event.kind === "turn-status" && event.state === "started"));
      assert.ok(normal.some((event) => event.kind === "turn-status" && event.state === "running" && event.phase === "tool"));
      assert.ok(normal.some((event) => event.kind === "turn-status" && event.state === "done"));
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
  }));
it("closes an open turn on restart and replays the terminal event once to a reconnecting phone", () =>
  withDir("kou-push-turn-restart-", async (dir) => {
    const r = await rig(dir);
    const openTurn = async (base: string, sessionId: string) =>
      ((await (await fetch(`${base}/history?sessionId=${sessionId}`, { headers: auth(r.token) })).json()) as { turn: { turnId: string } | null }).turn;
    r.channel.turnStatus({ turnId: "crashed", state: "started", sessionId: "work" });
    r.channel.turnStatus({ turnId: "crashed", state: "running", phase: "tool", detail: "read", sessionId: "work" });
    assert.equal((await openTurn(r.base, "work"))?.turnId, "crashed");
    assert.equal(await openTurn(r.base, "other"), null);
    const pending = await fetch(`${r.base}/pending`, { headers: auth(r.token) });
    const before = await pending.json() as { cursor: number; epoch: string };
    assert.equal(before.cursor, 2);
    assert.ok(before.epoch);
    r.close();

    const restarted = await rig(dir);
    try {
      const next = await fetch(`${restarted.base}/pending?since=${before.cursor}&epoch=${before.epoch}`, { headers: auth(r.token) });
      const body = await next.json() as { cursor: number; epoch: string; events: PushEvent[]; reset?: boolean };
      assert.equal(body.epoch, before.epoch);
      assert.equal(body.reset, undefined);
      assert.equal(body.cursor, 3);
      assert.deepEqual(body.events, [{
        kind: "turn-status", turnId: "crashed", state: "failed", reason: "Turn interrupted by server restart",
        sessionId: "work", at: body.events[0]?.at, id: 3,
      }]);
      assert.equal(await openTurn(restarted.base, "work"), null, "the session that was working learns its turn ended");
      assert.deepEqual(new EventQueue(join(dir, "queue.json")).since(3), [], "reopening does not close the same turn twice");
    } finally {
      restarted.close();
    }
  }));
