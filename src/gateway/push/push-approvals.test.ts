import { it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { until, withDir } from "../../testing/toolkit.js";
import { gated, type ToolContext } from "../../tools/context/context.js";
import { Policy } from "../../tools/policy.js";
import { Gateway } from "../index.js";
import type { ApprovalBrief } from "../../view/designer/designer.js";
import type { PushEvent } from "./queue.js";
import { auth, post, rig } from "../push-test-helpers.js";

it("unblocks the turn on a valid phone answer and leaves an expired approval pending", async () => {
  await withDir("kou-push-approval-", async (dir) => {
    const r = await rig(dir, { approvalTimeout: 4000 });
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (_, ctx) => {
        assert.ok(ctx.approver);
        return ctx.approver({ tool: "exec", args: { cmd: "ls" }, reason: "writes" });
      },
    });
    const pending = gateway.incoming({ id: "approval", channel: "push", user: "owner", text: "list" });

    await until(() => r.channel.events.since(0).some((e) => e.kind === "approval"));
    const events = (await (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).json()) as {
      events: PushEvent[];
    };
    const approval = events.events.find((e) => e.kind === "approval");
    assert.ok(approval?.requestId !== undefined, "the approval reaches the phone");
    const status = events.events.filter((e) => e.kind === "turn-status").at(-1);
    assert.equal(status?.phase, "approval");
    assert.equal(status?.detail, undefined);

    const invalid = await post(r.base, "/answer", { requestId: approval.requestId, side: "unknown" }, r.token);
    assert.equal(invalid.status, 400);
    const answer = await post(r.base, "/answer", { requestId: approval.requestId, side: "once" }, r.token);
    assert.equal(answer.status, 200);
    assert.equal((await pending).text, "once", "the answer is what the policy receives");
    r.close();

    const short = await rig(join(dir, "silence"), { approvalTimeout: 40 });
    try {
      const ctx: ToolContext = {
        dataDir: dir,
        policy: new Policy({ dataDir: dir, toolRules: { bash: "ask" } }),
        approver: (request) => short.channel.requestApproval("owner", request),
      };
      await assert.rejects(
        gated("bash", ctx, { command: "node --version" }, async () => assert.fail("must not run")),
        {
          status: "no-response",
          message: /^no approval response \(bash\): The approval request expired without an answer\. This action remains pending across all tools\.$/,
        },
      );
    } finally {
      short.close();
    }
  });
});
it("recovers a pending question on reconnect and records the first free-text answer", () =>
  withDir("kou-push-question-", async (dir) => {
    const r = await rig(dir, { approvalTimeout: 4000 });
    const question = { question: "Where should the report go?", options: ["Inbox", "Archive"] };
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (_, ctx) => JSON.stringify(await ctx.ask?.(question)),
    });
    const pending = gateway.incoming({ id: "question", channel: "push", user: "owner", text: "File the report" });
    pending.catch(() => undefined);
    const get = async (path: string) => (await fetch(`${r.base}${path}`, { headers: auth(r.token) })).json();
    const reply = (id: number, answer: unknown) => post(r.base, "/answer", { id, answer }, r.token);
    try {
      await until(() => r.channel.events.since(0).some((e) => e.kind === "question"));
      const opening = await get("/pending?since=0") as { events: PushEvent[]; cursor: number };
      const event = opening.events.find((e) => e.kind === "question");
      assert.ok(event);
      assert.deepEqual(event, { kind: "question", sessionId: "kou", id: event.id, at: event.at, ...question });
      assert.equal(event.expiresAt, undefined);
      await assert.rejects(r.channel.ask({ question: "One more?" }), /question is already pending/i);
      assert.equal((await reply(event.id + 100, "unknown")).status, 404);
      assert.equal((await reply(event.id, "  ")).status, 400);

      assert.deepEqual((await get("/history?limit=1")).questions, [event]);
      const answer = "Put it in the shared folder";
      const accepted = await reply(event.id, ` ${answer} `);
      assert.equal(accepted.status, 200);
      assert.deepEqual(await accepted.json(), { ok: true });
      assert.deepEqual(JSON.parse((await pending).text), { status: "pending", id: event.id });
      assert.equal((await reply(event.id, "another answer")).status, 404);
      const closed = await get(`/pending?since=${opening.cursor}`);
      assert.deepEqual(closed.events.find((e: PushEvent) => e.kind === "question-done"), { kind: "question-done", sessionId: "kou", id: event.id, answer });
      assert.ok(closed.cursor > opening.cursor);
      const history = await get("/history");
      assert.deepEqual(history.questions, []);
      assert.equal(history.messages.find((e: { kind: string }) => e.kind === "question")?.answer, answer);
    } finally {
      r.close();
      gateway.abortInProgress();
      await gateway.drain();
    }
  }));
it("answers a pending question with audio and replays a successful retry", () =>
  withDir("kou-push-question-audio-", async (dir) => {
    let calls = 0;
    let complete: (answer: string) => void = () => assert.fail("No transcription pending");
    const r = await rig(dir, {
      approvalTimeout: 4000,
      transcribe: async (audio, name) => {
        assert.equal(name, "reply.wav");
        if (audio[0] === 0) return null;
        calls++;
        return new Promise((resolve) => { complete = resolve; });
      },
    });
    const reply = (id: number, token?: string, body = Buffer.from("voice")) =>
      fetch(`${r.base}/answer/audio?id=${id}&name=reply.wav`, {
        method: "POST",
        headers: { "content-type": "audio/wav", ...(token === undefined ? {} : auth(token)) },
        body,
      });
    try {
      const outcome = r.channel.ask({ question: "Where?" });
      const question = r.channel.events.since(0).find((event) => event.kind === "question");
      assert.ok(question);
      assert.equal((await reply(question.id)).status, 401);
      assert.equal((await reply(question.id + 1, r.token)).status, 404);
      assert.equal((await reply(question.id, r.token, Buffer.of(0))).status, 422);
      const first = reply(question.id, r.token);
      await until(() => calls === 1);
      const concurrent = reply(question.id, r.token);
      complete(" Put it in the archive ");
      for (const response of await Promise.all([first, concurrent, reply(question.id, r.token)])) {
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true, answer: "Put it in the archive" });
      }
      assert.deepEqual(await outcome, { status: "pending", id: question.id });
      assert.equal(calls, 1);
      assert.deepEqual(r.channel.events.since(0).map((event) => event.kind), ["question", "question-done", "user"]);
    } finally {
      r.close();
    }
  }));
it("does not settle a question that is cancelled during audio transcription", () =>
  withDir("kou-push-expiring-audio-", async (dir) => {
    let complete: ((answer: string) => void) | undefined;
    const r = await rig(dir, {
      approvalTimeout: 1000,
      transcribe: async () => new Promise((resolve) => { complete = resolve; }),
    });
    try {
      const outcome = r.channel.ask({ question: "Where?" });
      const question = r.channel.events.since(0).find((event) => event.kind === "question");
      assert.ok(question);
      const reply = fetch(`${r.base}/answer/audio?id=${question.id}&name=reply.wav`, {
        method: "POST",
        headers: { "content-type": "audio/wav", ...auth(r.token) },
        body: Buffer.from("voice"),
      });
      await until(() => complete !== undefined);
      assert.equal((await outcome).status, "pending");
      await post(r.base, "/answer", {id: question.id, cancel: true}, r.token);
      assert.ok(complete);
      complete("Too late");
      assert.equal((await reply).status, 404);
      const closed = r.channel.events.since(question.id);
      assert.equal(closed.length, 1);
      assert.ok(closed[0]?.kind === "question-done" && closed[0].answer === undefined);
    } finally {
      r.close();
    }
  }));
it("keeps independent multi-question cards across restart and consumes a complete answer once", () =>
  withDir("kou-push-question-restart-", async (dir) => {
    const first = await rig(dir, { dataDir: dir, approvalTimeout: 1 });
    const questions = Array.from({ length: 5 }, (_, i) => ({ question: "Field " + i }));
    const a = await first.channel.ask({ ...questions[0]!, questions }, undefined, "a");
    const b = await first.channel.ask({ question: "Second?" }, undefined, "b");
    assert.ok(a.status === "pending" && b.status === "pending");
    await first.channel.stop();
    const r = await rig(dir, { dataDir: dir });
    try {
      const send = (answers: string[]) => post(r.base, "/answer", { id: a.id, answers }, r.token);
      assert.equal((await send(["partial"])).status, 400);
      assert.equal((await send(Array(6).fill("extra"))).status, 400);
      const answers = questions.map((_, i) => "value " + i);
      assert.equal((await send(answers)).status, 200);
      assert.equal((await send(answers)).status, 404);
      const messages = r.channel.events.since(0).filter(e => e.kind === "user");
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.sessionId, "a");
      assert.match(messages[0]!.text, /Field 4\nvalue 4/);
      assert.equal((await post(r.base, "/answer", {id: b.id, cancel: true}, r.token)).status, 200);
    } finally {
      r.close();
    }
  }));
it("keeps the recipient of a call too long to show, says it was shortened and lets no credential through", () =>
  withDir("kou-push-approval-long-", async (dir) => {
    const r = await rig(dir, { approvalTimeout: 4000 });
    const done = new AbortController();
    const ask = (shown: unknown) => {
      void r.channel.requestApproval("owner", { tool: "mcp", args: {}, shown, reason: "asks" }, done.signal);
      const event = r.channel.events.since(0).filter((item) => item.kind === "approval").at(-1);
      assert.ok(event?.kind === "approval" && (event.details?.length ?? 0) <= 20_000);
      return {
        shown: JSON.parse(event.details ?? "null") as Record<string, unknown>,
        shortened: event.detailsShortened,
        missing: event.recipientsShortened,
      };
    };
    const long = ask({ body: "word ".repeat(9_000), path: "report.pdf", to: ["ana@example.com"] });
    assert.deepEqual([long.shown.to, long.shown.path, long.shortened], [["ana@example.com"], "report.pdf", true]);
    assert.match(String(long.shown.body), /^word .*…$/s);

    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`field${i}`, [i, "value"]]));
    const wide = ask({ ...many, to: "ana@example.com" });
    assert.deepEqual([wide.shown.to, wide.shortened], ["ana@example.com", true]);

    const people = Array.from({ length: 500 }, (_, i) => `person${i}@example.com`);
    const list = ask({ draft: { message: { body: "word ".repeat(9_000), to: people } } });
    assert.deepEqual((list.shown as { draft: { message: { to: string[] } } }).draft.message.to, people, "recipients are the last thing to go");
    assert.deepEqual([list.shortened, list.missing], [true, undefined]);
    const crowd = ask({ to: Array.from({ length: 5_000 }, (_, i) => `person${i}@example.com`) });
    assert.deepEqual([crowd.shortened, crowd.missing], [true, true]);

    const secret = ask({ attendees: ["ana@example.com"], url: "db://user:synthetic@example.com/a", token: "synthetic" });
    assert.deepEqual(secret.shown, { attendees: ["ana@example.com"], url: "db://user:[REDACTED]@example.com/a", token: "[REDACTED]" });
    assert.equal(secret.shortened, undefined);

    const urls = [":443?x@fake.example/a", "?x:y@fake.example/a", "#x:y@fake.example/a", "\\x:y@fake.example/a"].map((rest) => `https://real.example${rest}`)
      .concat("https://user:synthetic@real.example/a", "https://user:synth@etic@real.example/a", "https://real.example/a");
    for (const [i, url] of (ask({ cc: "ana@example.com", urls }).shown.urls as string[]).entries()) {
      assert.equal(new URL(url).host, new URL(urls[i] ?? "").host, "the host in view is where the call goes");
      assert.ok(url.includes("real.example") && !/synth|etic/.test(url));
    }

    const letters = "a".repeat(200_000);
    const { shown } = ask({
      command: "curl https://real.example;x@fake.example",
      database: "postgres://user:pa#ss?1@db.example/x",
      link: "https://user:synthetic@real.example/a",
      note: letters,
    });
    assert.equal(shown.command, "curl https://real.example;x@fake.example");
    assert.equal(shown.database, "postgres://user:[REDACTED]@db.example/x");
    assert.equal(shown.link, "https://user:[REDACTED]@real.example/a");
    assert.match(String(shown.note), /^a+…$/);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(ask(cyclic).shortened, true, "arguments that cannot be read are never silent");
    done.abort();
    r.close();
  }));

it("an approval that arrived while the app was closed is waiting when it opens", async () => {
  await withDir("kou-push-approval-history-", async (dir) => {
    const r = await rig(dir, { approvalTimeout: 4000 });
    const body = "Hello. ".repeat(40);
    const pending = r.channel.requestApproval("owner", {
      tool: "exec", args: { cmd: "rm -rf build" }, shown: { to: "ana@example.com", token: "synthetic", body }, reason: "deletes",
    });

    type Waiting = { approvals: Array<{ requestId: string; text: string; preview: string; details: string; detailsShortened?: boolean; options: Array<{ id: string }>; expiresAt: string }> };
    const read = async (): Promise<Waiting> =>
      (await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json()) as Waiting;

    const opening = await read();
    const approval = opening.approvals[0];
    assert.ok(approval !== undefined, "the waiting approval is in what the phone reads on open");
    assert.match(approval.text, /^exec: .*deletes/, "with what it is asking for");
    assert.equal(approval.preview.length, 181, "a short view of the arguments");
    assert.doesNotMatch(approval.preview + approval.text, /example\.com/, "without the address, which only the details show");
    assert.equal(approval.detailsShortened, undefined);
    assert.deepEqual(JSON.parse(approval.details), { to: "ana@example.com", token: "[REDACTED]", body }, "and all of them, without secrets");
    assert.deepEqual(approval.options.map((o) => o.id), ["once", "no"], "and its options");
    assert.ok(Date.parse(approval.expiresAt) > Date.now(), "and how long it has left");

    assert.equal((await post(r.base, "/answer", { requestId: approval.requestId, side: "once" }, r.token)).status, 200);
    assert.equal(await pending, "once");
    assert.deepEqual((await read()).approvals, [], "answered, it is not offered again");

    r.channel.events.push({ kind: "approval", requestId: "vencida", text: "exec: x", options: [], expiresAt: Date.now() - 1 });
    assert.deepEqual((await read()).approvals, [], "and one that ran out of time is not offered either");
    r.close();
  });
});

it("sends the card of an approval once drawn, keeps it for who opens later and says when it could not be drawn", () =>
  withDir("kou-push-approval-card-", async (dir) => {
    const card = { html: "<div>Send it?</div>", go: "Send", ok: "Sent", no: "Not sent" };
    const drawn: Array<(design: typeof card | null) => void> = [];
    const briefs: ApprovalBrief[] = [];
    const r = await rig(dir, { approvalTimeout: 4000, designer: {
      approval: (brief) => {
        briefs.push(brief);
        return new Promise((resolve) => { drawn.push(resolve); });
      },
      widget: async () => null,
    } });
    type Waiting = { approvals: Array<{ requestId: string; designing?: true; card?: typeof card }> };
    const read = async () => ((await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json()) as Waiting).approvals;
    const designs = () => r.channel.events.since(0).filter((event) => event.kind === "approval-design");
    try {
      r.channel.events.push({ kind: "user", sessionId: "kou", text: "Write to Ana" });
      const about = { name: "send", description: "Sends a message" };
      const first = r.channel.requestApproval("owner", { tool: "mcp", args: {}, shown: { to: "ana@example.com", token: "synthetic" }, about, reason: "asks" });
      assert.equal((await read())[0]?.designing, true, "the request already waits while its card is drawn");
      assert.deepEqual(briefs, [{ tool: "mcp", ...about, args: { to: "ana@example.com", token: "[REDACTED]" }, request: "Write to Ana" }]);
      drawn[0]?.(card);
      await until(() => designs().length === 1);
      const [waiting] = await read();
      assert.deepEqual([waiting?.designing, waiting?.card], [undefined, card]);
      await post(r.base, "/answer", { requestId: waiting?.requestId, side: "once" }, r.token);
      assert.equal(await first, "once");

      const second = r.channel.requestApproval("owner", { tool: "exec", args: { cmd: "ls" }, reason: "asks" });
      drawn[1]?.(null);
      await until(() => designs().length === 2);
      const [plain] = await read();
      assert.deepEqual([plain?.designing, plain?.card], [undefined, undefined], "the person decides on the call as it came");
      await post(r.base, "/answer", { requestId: plain?.requestId, side: "no" }, r.token);
      assert.equal(await second, "no");

      const long = new AbortController();
      void r.channel.requestApproval("owner", { tool: "exec", args: { cmd: "word ".repeat(9_000) }, reason: "asks" }, long.signal);
      void r.channel.requestApproval("owner", { tool: "vault", args: { action: "fill" }, reason: "asks" }, long.signal);
      assert.ok((await read()).every((item) => item.designing === undefined), "neither a shortened call nor a saved password is drawn");
      long.abort();
    } finally {
      r.close();
    }
  }));
