// The background self-review: what it is allowed to touch, when the cadence
// fires, and the queue that runs it one at a time without ever breaking.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildReviewerSystem, confirmedWrite, REVIEW_THRESHOLD_OUTPUT_TOKENS, ReviewCadence } from "./self-review.js";
import { createReview } from "../app/review.js";
import { activityPathFor, localDate } from "../memory/journal.js";
import { policyFor, runExecute, withDir } from "../testing/toolkit.js";
import type { TranscriptMessage } from "../session/index.js";
import { createSession, deleteSession } from "../session/index.js";
import { appendMessages, withDb } from "../session/store.js";
import { ReviewQueue } from "./queue.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("the self-review", () => {
  it("keeps separate session counters, queued work and successful positions across restarts", () =>
    withDir("kou-review-sessions-", async dir => {
      const seen: string[] = [];
      let release!: () => void;
      const block = new Promise<void>(resolve => { release = resolve; });
      const ctx = (sessionId: string) => ({ user:"test", sessionId, signal: new AbortController().signal });
      const make = () => createReview({
        config:{memoryDir:""}, dataDir:dir, policy:policyFor(dir), skillsDirs:[dir],
        memoryLimits:{user:100,memory:100}, systemChannel:"test", rawConfig:{},
        resolveModel: ({sessionId}) => ({profile:"default",profileName:"Default",model:sessionId!,fallback:"",reasoning:"provider-default",fallbackReasoning:"provider-default",contextWindowOverride:null,fallbackContextWindowOverride:null}),
        createProviderFor: id => ({model:id}) as never, runCurator: () => {},
        runReview: async ({model,snapshot}) => {
          assert.ok(snapshot.every(m => m.content === String(model)));
          seen.push(String(model));
          if (String(model) === "alpha") await block;
          return "";
        },
      });
      const turn = async (review:ReturnType<typeof make>, id:string, count:number) => {
        const rows = Array.from({length:count}, () => ({role:"user" as const, content:id}));
        await appendMessages(dir,id,rows);
        await review.afterTurn(rows,ctx(id));
      };
      const first = make();
      await turn(first,"alpha",9);
      await turn(first,"beta",1);
      first.addOutputTokens(REVIEW_THRESHOLD_OUTPUT_TOKENS-1,"beta");
      await first.queue.drain();
      assert.deepEqual(seen,[]);
      const second = make();
      await turn(second,"alpha",1);
      second.addOutputTokens(1,"beta");
      await turn(second,"beta",1);
      await turn(second,"gamma",10);
      release();
      await second.queue.drain();
      assert.deepEqual(seen,["alpha","beta","gamma"]);
      const third = make();
      await third.forceReview(ctx("beta"));
      await third.queue.drain();
      assert.equal(seen.length,3);
    }));
  it("does not replay confirmed writes after a reviewer restart", () =>
    withDir("kou-review-replay-", async dir => {
      const sessionId = "alpha";
      const shutdown = new AbortController();
      await appendMessages(dir, sessionId, [{ role: "user", content: "test" }]);
      let calls = 0;
      const make = () => createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [join(dir, "skills")], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: null, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        runReview: async ({ tools }) => {
          await runExecute(tools["write"], { path: "skills/live/SKILL.md", content: "---\nname: live\ndescription: live\n---\n" });
          if (++calls === 1) {
            shutdown.abort();
            throw new Error("interrupted");
          }
          return "";
        },
      });
      const first = make();
      await first.forceReview({ user: "test", sessionId, signal: shutdown.signal });
      await first.queue.drain();
      assert.ok(withDb(dir, db => db.prepare("SELECT 1 FROM review_pending WHERE session=?").get(sessionId)));
      const path = join(dir, "skills/live/SKILL.md");
      await writeFile(path, "newer change");
      const restarted = make();
      await restarted.queue.drain();
      assert.equal(calls, 1, "composition does not start pending work");
      restarted.resumePending();
      await restarted.queue.drain();
      assert.equal(calls, 2);
      assert.equal(await readFile(path, "utf8"), "newer change");
      assert.equal(withDb(dir, db => db.prepare("SELECT 1 FROM review_pending").get()), undefined);
    }));

  it("coalesces identical successful reviews while allowing failed and changed snapshots through", () =>
    withDir("kou-review-", async (dir) => {
      const ctx = { user: "test", signal: new AbortController().signal };
      let content = "first";
      const calls: string[] = [];
      const review = createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [dir], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: null, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        loadTranscript: async () => [{ role: "user", content }],
        runReview: async ({ snapshot, onStepMessages }) => {
          calls.push(snapshot[0]!.content);
          if (calls.length === 1) throw new Error("aborted");
          await onStepMessages?.([{ role: "assistant", content: "checked " + snapshot[0]!.content }]);
          return "";
        },
      });
      const force = async () => {
        await review.forceReview(ctx);
        await review.queue.drain();
      };
      await force();
      review.addOutputTokens(REVIEW_THRESHOLD_OUTPUT_TOKENS);
      await review.afterTurn([], ctx);
      await force();
      content = "second";
      await force();
      assert.deepEqual(calls, ["first", "first", "second"]);
      const evidence = withDb(dir, db => db.prepare("SELECT content FROM messages WHERE agent LIKE 'review-%' AND role='assistant' ORDER BY id").all());
      assert.deepEqual(evidence.map(row => row.content), ["checked first", "checked second"]);
    }));

  it("counts only confirmed manual and memory mutations as writes", () => {
    assert.equal(confirmedWrite("manual", { id: "ops", version: 3, body: "raw" }), undefined);
    assert.equal(confirmedWrite("manual", { ok: true, id: "ops", version: 4, route: "Ops > Runbook" }), 'manual "ops" at version 4');
    assert.equal(confirmedWrite("memory", { path: "USER.md", version: "abc", content: "raw" }), undefined);
    assert.equal(confirmedWrite("memory", { path: "USER.md", changed: false }), undefined);
    assert.equal(confirmedWrite("memory", { path: "USER.md", changed: true }), 'memory "USER.md"');
  });

  it("allows edits to memory and profile skills and edits the manual directly", () => {
    const system = buildReviewerSystem({ memoryDir: "memory", skillsDirs: ["skills"] });
    assert.match(system, /already applied it[\s\S]+Open the raw note[\s\S]+write action/);
    assert.match(system, /matching kebab-case name[\s\S]+cases\/index\.md/);
    assert.match(system, /write action[\s\S]+version you read[\s\S]+undo/);
    assert.doesNotMatch(system, /while keeping the earlier entry/i);
    assert.doesNotMatch(system, /If no skill fits, create one/i);
  });

  it("keeps the longer report for Dreaming while the log shows a redacted 500-char summary", () =>
    withDir("kou-review-report-", async (dir) => {
      const ctx = { user: "test", signal: new AbortController().signal };
      const report = `change: notes updated. why: user corrected it twice. sk-1234567890123456789012 ${'x'.repeat(550)} RATIONALE`;
      const review = createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [dir], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: null, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        loadTranscript: async () => [{ role: "user", content: "review this" }],
        runReview: async () => report,
      });
      let logged = "";
      const original = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        // The test runner reports its results through the same stream, as bytes.
        if (typeof chunk !== "string") return original(chunk);
        logged += chunk;
        return true;
      }) as typeof process.stdout.write;
      try {
        await review.forceReview(ctx);
        await review.queue.drain();
      } finally {
        process.stdout.write = original;
      }
      const stored = await readFile(activityPathFor(dir, localDate()), "utf-8");
      assert.match(stored, /change: notes updated[\s\S]+RATIONALE/);
      assert.doesNotMatch(stored, /sk-1234567890123456789012/);
      assert.match(logged, /sk-\[REDACTED\]|\[REDACTED\]/);
      assert.doesNotMatch(logged, /RATIONALE|sk-1234567890123456789012/);
      assert.ok(logged.includes("[review] self-improvement ran"));
    }));

  it("records the reviewer's account of what it saw separately from its own change report", () =>
    withDir("kou-review-journal-", async (dir) => {
      const chat = createSession(dir, "Alpha");
      const ctx = { user: "test", sessionId: chat.id, signal: new AbortController().signal };
      let calls = 0;
      let duringReview: (() => void) | undefined;
      const review = createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [dir], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: null, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        loadTranscript: async () => [{ role: "user", content: "review this" }],
        runReview: async ({ tools }) => {
          calls += 1;
          if (duringReview !== undefined) {
            duringReview();
            return "Late rationale.\n<journal>Late account.</journal>";
          }
          await runExecute(tools["write"], { path: "skills/live/SKILL.md", content: "---\nname: live\ndescription: live\n---\n" });
          return "Rationale for Dreaming.\n<journal>Se cerró el pedido y quedó entregado.</journal>";
        },
      });
      await review.forceReview(ctx);
      await review.queue.drain();
      const stored = await readFile(activityPathFor(dir, localDate()), "utf-8");
      assert.match(stored, /<!-- source:self-review -->[\s\S]*\[self-review\] Se cerró el pedido y quedó entregado\./);
      assert.ok(stored.includes(`<!-- session:${chat.id} -->`));
      assert.match(stored, /\[review\] Rationale for Dreaming\./);
      assert.doesNotMatch(stored, /<journal>|<\/journal>/);
      await review.forceReview(ctx);
      await review.queue.drain();
      assert.equal(calls, 1, "the same snapshot is not reviewed twice");

      const gone = createSession(dir, "Gone");
      duringReview = () => { deleteSession(dir, gone.id); };
      await review.forceReview({ ...ctx, sessionId: gone.id });
      await review.queue.drain();
      assert.equal(calls, 2);
      assert.equal(await readFile(activityPathFor(dir, localDate()), "utf-8"), stored, "a chat deleted during its review leaves no account");
    }));

  it("ignores earlier transcript writes, reads and failed runs", () =>
    withDir("kou-review-writes-", async (dir) => {
      const ctx = { user: "test", signal: new AbortController().signal };
      const oldSkill = join(dir, "skills", "demo", "SKILL.md");
      const snapshot: TranscriptMessage[] = [
        { role: "user", content: "review this" },
        { role: "tool", content: "", raw: JSON.stringify({ role: "tool", content: [
          { type: "tool-result", toolCallId: "w", toolName: "write", output: { type: "json",
            value: { path: oldSkill, bytes: 12 } } },
          { type: "tool-result", toolCallId: "r", toolName: "read", output: { type: "json",
            value: { path: "skills/source.md", content: "READ-ONLY" } } },
        ] }) },
      ];
      const make = (runReview: NonNullable<Parameters<typeof createReview>[0]["runReview"]>) => createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [join(dir, "skills")], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: 90_000, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        loadTranscript: async () => snapshot, runReview,
      });
      const activity = () => readFile(activityPathFor(dir, localDate()), "utf-8").catch(() => "");
      await mkdir(join(dir, "skills"), { recursive: true });
      await writeFile(join(dir, "skills", "source.md"), "READ-ONLY");

      let window: number | undefined;
      const reading = make(async ({ tools, contextWindow }) => {
        window = contextWindow;
        const result = await runExecute(tools["read"], { path: "skills/source.md" });
        assert.equal((result as { content?: string }).content, "READ-ONLY");
        return "";
      });
      await reading.forceReview(ctx);
      await reading.queue.drain();
      assert.equal(window, 90_000, "the review is limited by the window of its own model");
      assert.equal(await activity(), "", "earlier writes and reads are not reported");

      const failing = make(async () => { throw new Error("review failed"); });
      await failing.forceReview(ctx);
      await failing.queue.drain();
      assert.equal(await activity(), "", "a failed run does not report earlier writes");
    }));

  it("reports only this review's writes, alongside its rationale, with secrets redacted", () =>
    withDir("kou-review-report-writes-", async (dir) => {
      const ctx = { user: "test", signal: new AbortController().signal };
      const oldSkill = join(dir, "skills", "demo", "SKILL.md");
      const snapshot: TranscriptMessage[] = [
        { role: "user", content: "review this" },
        { role: "tool", content: "", raw: JSON.stringify({ role: "tool", content: [
          { type: "tool-result", toolCallId: "w", toolName: "write", output: { type: "json",
            value: { path: oldSkill, bytes: 12 } } },
        ] }) },
      ];
      const make = (runReview: NonNullable<Parameters<typeof createReview>[0]["runReview"]>) => createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: policyFor(dir),
        skillsDirs: [join(dir, "skills")], memoryLimits: { user: 100, memory: 100 }, systemChannel: "test",
        rawConfig: {}, resolveModel: () => ({ profile: "default", profileName: "Default", model: "test", fallback: "", reasoning: "provider-default", fallbackReasoning: "provider-default", contextWindowOverride: null, fallbackContextWindowOverride: null }),
        createProviderFor: () => ({ model: {} }) as never, runCurator: () => {},
        loadTranscript: async () => snapshot, runReview,
      });
      const activity = () => readFile(activityPathFor(dir, localDate()), "utf-8");

      const emptySummary = make(async ({ tools }) => {
        await runExecute(tools["write"], { path: "skills/live/SKILL.md", content: "---\nname: live\ndescription: live\n---\n" });
        return "";
      });
      await emptySummary.forceReview(ctx);
      await emptySummary.queue.drain();
      const live = await activity();
      assert.match(live, /Confirmed writes: write "skills\/live\/SKILL\.md"/);
      assert.doesNotMatch(live, /skills\/demo\/SKILL\.md/);
      assert.ok(!live.includes(dir), "no absolute path");

      const sampleKey = `sk-${"x".repeat(24)}`;
      const combined = make(async ({ tools }) => {
        await runExecute(tools["write"], { path: "skills/combined/SKILL.md", content: "---\nname: combined\ndescription: combined\n---\n" });
        return `Verified method; token=${sampleKey}`;
      });
      await combined.forceReview(ctx);
      await combined.queue.drain();
      const report = await activity();
      assert.match(report, /Verified method/);
      assert.match(report, /Confirmed writes: write "skills\/combined\/SKILL\.md"/);
      assert.ok(!report.includes(sampleKey));
      assert.match(report, /\[REDACTED\]/);
      assert.doesNotMatch(report, /skills\/demo\/SKILL\.md/);
    }));
});

describe("ReviewCadence", () => {
  it("fires on whichever threshold is reached first and resets all counters", () => {
    const c = new ReviewCadence({ userMessages: 3, toolCalls: 3, outputTokens: 1000 });
    c.ingest([{ role: "user" }, { role: "assistant" }, { role: "user" }, { role: "user", name: "system" }]);
    c.addOutputTokens(500);
    assert.deepEqual([c.shouldFire(), c.userMessages], [false, 2], "synthetic turns do not count");
    c.ingest([{ role: "user" }]);
    assert.equal(c.shouldFire(), true);
    assert.match(c.firedBy(), /user messages/);
    c.reset();
    assert.deepEqual([c.shouldFire(), c.userMessages, c.toolCalls, c.outputTokens], [false, 0, 0, 0]);

    const tool = new ReviewCadence({ userMessages: 100, toolCalls: 3, outputTokens: 100_000 });
    tool.ingest([{ role: "tool" }, { role: "tool" }]);
    assert.equal(tool.shouldFire(), false);
    tool.ingest([{ role: "tool" }]);
    assert.deepEqual([tool.shouldFire(), /tool calls/.test(tool.firedBy())], [true, true]);

    const tokens = new ReviewCadence({ userMessages: 100, toolCalls: 100, outputTokens: 1000 });
    tokens.addOutputTokens(500);
    assert.equal(tokens.shouldFire(), false);
    tokens.addOutputTokens(600);
    assert.deepEqual([tokens.shouldFire(), /output tokens/.test(tokens.firedBy())], [true, true]);
    for (const invalid of [-100, Number.NaN, Number.POSITIVE_INFINITY]) tokens.addOutputTokens(invalid);
    assert.equal(tokens.outputTokens, 1100, "invalid token values are ignored");
  });
});

describe("the review queue", () => {
  it("runs one at a time, coalescing pending work, and a failure does not break it", async () => {
    const q = new ReviewQueue();
    const order: string[] = [];
    q.enqueue(async () => {
      await sleep(30);
      order.push("a");
    });
    q.enqueue(async () => {
      order.push("b");
    });
    await q.drain();
    assert.deepEqual(order, ["a", "b"], "never two at once, in order");

    const coalescing = new ReviewQueue();
    const done: string[] = [];
    coalescing.enqueue(async () => {
      await sleep(40);
      done.push("1");
    });
    coalescing.enqueue(async () => {
      done.push("2");
    });
    coalescing.enqueue(async () => {
      done.push("3");
    });
    await coalescing.drain();
    assert.deepEqual(done, ["1", "3"], "while one runs, only the latest pending task survives");

    const failing = new ReviewQueue();
    const after: string[] = [];
    failing.enqueue(async () => {
      throw new Error("boom");
    });
    failing.enqueue(async () => {
      after.push("ok");
    });
    await failing.drain();
    assert.deepEqual(after, ["ok"]);
  });
});
