// Automatic isolated todo review through the production routine wiring.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { activityPathFor, localDate } from "../memory/journal.js";
import { createTodoReviewer } from "./todo-review.js";
import { setupRoutine } from "./routine/routine.js";
import { EventQueue, Gateway } from "../gateway/index.js";
import { TestChannel } from "../testing/channel.js";
import type { Incoming } from "../gateway/index.js";
import { appendMessages, createSession, defaultSessionId, deleteSession, lastNoticeAt, loadTranscript } from "../session/index.js";
import { loadTodoFollowupState } from "../tools/todo/todo-followup.js";
import { saveTodoItems } from "../tools/todo/todo-store.js";
import type { TodoItem } from "../tools/todo/todo-store.js";
import { Policy } from "../tools/policy.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { policyFor, routineSetupDeps, runTool, until, withDir } from "../testing/toolkit.js";

function dueItem(id: string, sessionId: string, title: string): TodoItem {
  const old = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id,
    title,
    content: `Verify the synthetic fixture for ${title}.`,
    sessionId,
    nextCheckAt: new Date(Date.now() - 60_000).toISOString(),
    createdAt: old,
    updatedAt: old,
  };
}

function saveDue(dir: string, items: readonly TodoItem[]): Promise<void> {
  return saveTodoItems(dir, { next_id: items.length + 1, items: [...items] });
}

async function waitForState(
  dir: string,
  ready: (items: Awaited<ReturnType<typeof loadTodoFollowupState>>["items"]) => boolean,
): Promise<void> {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    const { items } = await loadTodoFollowupState(dir);
    if (ready(items)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("todo review state did not settle");
}

describe("automatic isolated todo review", () => {
  it("runs from the real wiring, reads linked history on demand, and delivers only send_message to its chat", () =>
    withDir("kou-todo-review-isolated-", async (dir) => {
      const bound = createSession(dir, "Work");
      const other = createSession(dir, "Other");
      const base = defaultSessionId(dir);
      const queue = new EventQueue(join(dir, "push", "queue.json"));
      queue.push({ kind: "user", text: "BOUND-HISTORY-ONLY", sessionId: bound.id });
      queue.push({ kind: "user", text: "OTHER-HISTORY-SECRET", sessionId: other.id });
      queue.push({ kind: "user", text: "DEFAULT-HISTORY-SECRET" });
      await appendMessages(dir, bound.id, [{ role: "user", content: "TRANSCRIPT-BOUND-ONLY" }]);
      const item = dueItem("t-1", bound.id, "Synthetic renewal");
      await saveDue(dir, [item]);

      const delivered: Array<{ text: string; sessionId?: string }> = [];
      const gatewayChannel = new TestChannel();
      const gatewayCalls: string[] = [];
      const gateway = new Gateway({
        channels: [gatewayChannel],
        handle: async (text, ctx) => {
          gatewayCalls.push(`${text}:${ctx.sessionId ?? ""}`);
          return "chat should not run";
        },
      });
      let scheduled = 0;
      const originalSchedule = gateway.schedule.bind(gateway);
      gateway.schedule = async (...args) => {
        scheduled += 1;
        return originalSchedule(...args);
      };

      let runs = 0;
      const routine = await setupRoutine(routineSetupDeps(dir, {
        gateway,
        channels: [{ name: "push", receive: () => undefined,
          send: async (out: { text: string; sessionId?: string }) => {
            delivered.push({ text: out.text, ...(out.sessionId !== undefined ? { sessionId: out.sessionId } : {}) });
          },
        }],
        runOnce: (async (opts: { system?: string; messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          runs += 1;
          assert.match(opts.system ?? "", /# Isolated task review/);
          assert.equal(opts.messages.length, 1, "the review starts with only its task message");
          const prompt = String(opts.messages[0]?.content ?? "");
          assert.match(prompt, /\bt-1\b/);
          assert.doesNotMatch(prompt, /BOUND-HISTORY-ONLY|OTHER-HISTORY-SECRET|DEFAULT-HISTORY-SECRET|TRANSCRIPT-BOUND-ONLY/);
          const history = await runTool(opts.tools["search_history"], { view: "chat" });
          assert.deepEqual(
            ((history["messages"] ?? []) as Array<{ text?: string }>).map((entry) => entry.text),
            ["BOUND-HISTORY-ONLY"],
          );
          const current = (await runTool(opts.tools["todo"], { action: "get", id: "t-1" }))["item"] as { updatedAt: string };
          assert.equal(current.updatedAt, item.updatedAt);
          const updated = await runTool(opts.tools["todo"], {
            action: "update",
            id: "t-1",
            context: "Reviewed synthetic source.",
            nextCheckAt: new Date(Date.now() + 86_400_000).toISOString(),
            expectedUpdatedAt: current.updatedAt,
          });
          assert.equal(updated["ok"], true);
          const staged = await runTool(opts.tools["send_message"], {
            text: "Synthetic renewal needs a decision.",
            context: "Internal evidence.",
          });
          assert.equal(staged["staged"], true);
          return { text: "RAW-MODEL-OUTPUT-SECRET" };
        }) as never,
      }));
      try {
        await until(() => delivered.length === 1, 6_000);
        await waitForState(dir, (items) => items["t-1"]?.lastSuccessAt !== undefined);
        assert.deepEqual(delivered, [{ text: "Synthetic renewal needs a decision.", sessionId: bound.id }]);
        assert.equal(delivered.some((entry) => entry.text.includes("RAW-MODEL-OUTPUT")), false);
        assert.deepEqual([runs, scheduled, gatewayCalls.length, gatewayChannel.sent.length], [1, 0, 0, 0]);
        const activity = await readFile(activityPathFor(dir, localDate()), "utf-8");
        assert.match(activity, new RegExp(`<!-- session:${bound.id} -->\\n<!-- source:todo-review -->\\n\\n\\[todo-review\\] Synthetic renewal needs a decision\\.`));
        assert.deepEqual(
          (await loadTranscript(dir, bound.id)).map((message) => message.content),
          ["TRANSCRIPT-BOUND-ONLY"],
          "the review injects neither turns nor todo notices into the chat",
        );
        assert.equal(await lastNoticeAt(dir, other.id), undefined);
        assert.equal(await lastNoticeAt(dir, base), undefined);
        assert.notEqual(await lastNoticeAt(dir, bound.id), undefined);
      } finally {
        routine.stop();
        gateway.close();
      }
    }));

  it("keeps raw model output and silent reviews out of delivery while recording the review", () =>
    withDir("kou-todo-review-silent-", async (dir) => {
      const rawChat = createSession(dir, "Raw");
      const silentChat = createSession(dir, "Silent");
      await appendMessages(dir, rawChat.id, [{ role: "user", content: "CHAT-ONE-UNTOUCHED" }]);
      await appendMessages(dir, silentChat.id, [{ role: "user", content: "CHAT-TWO-UNTOUCHED" }]);
      await saveDue(dir, [
        dueItem("t-1", rawChat.id, "Raw output item"),
        dueItem("t-2", silentChat.id, "Silent item"),
      ]);
      const delivered: unknown[] = [];
      let runs = 0;
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined,
          send: async (out: { text: string; sessionId?: string }) => {
            delivered.push(out);
          },
        }],
        runOnce: (async (opts: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          runs += 1;
          const prompt = String(opts.messages[0]?.content ?? "");
          if (prompt.includes("t-1")) return { text: "RAW-OUTPUT-NEVER-DELIVERED" };
          const sent = await runTool(opts.tools["send_message"], { text: SILENT_TOKEN });
          assert.equal(sent["silent"], true);
          return { text: "TEXT-WITH-SILENCE-NEVER-DELIVERED" };
        }) as never,
      }));
      try {
        await waitForState(
          dir,
          (items) => items["t-1"]?.lastSuccessAt !== undefined && items["t-2"]?.lastSuccessAt !== undefined,
        );
        assert.equal(runs, 2);
        assert.deepEqual(delivered, []);
        assert.deepEqual((await loadTranscript(dir, rawChat.id)).map((message) => message.content), ["CHAT-ONE-UNTOUCHED"]);
        assert.deepEqual((await loadTranscript(dir, silentChat.id)).map((message) => message.content), ["CHAT-TWO-UNTOUCHED"]);
        const activity = await readFile(activityPathFor(dir, localDate()), "utf-8");
        assert.equal(activity.match(/\[todo-review\] Task review finished with no changes or notices\./g)?.length, 2);
        assert.match(activity, new RegExp(`<!-- session:${rawChat.id} -->`));
        assert.match(activity, new RegExp(`<!-- session:${silentChat.id} -->`));
      } finally {
        routine.stop();
      }
    }));

  it("keeps a failed review quiet and leaves a retry window", () =>
    withDir("kou-todo-review-failure-", async (dir) => {
      const bound = createSession(dir, "Work");
      await appendMessages(dir, bound.id, [{ role: "user", content: "FAILURE-CHAT-UNTOUCHED" }]);
      await saveDue(dir, [dueItem("t-1", bound.id, "Failing task")]);
      const delivered: unknown[] = [];
      let attempts = 0;
      const started = Date.now();
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined,
          send: async (out: { text: string; sessionId?: string }) => {
            delivered.push(out);
          },
        }],
        runOnce: (async () => {
          attempts += 1;
          throw Object.assign(new Error("synthetic provider returned 400 Bad Request"), { statusCode: 400 });
        }) as never,
      }));
      try {
        await waitForState(dir, (items) => items["t-1"]?.attempts === 1 && items["t-1"]?.nextAttemptAt !== undefined);
        assert.deepEqual([attempts, delivered.length], [1, 0]);
        const state = (await loadTodoFollowupState(dir)).items["t-1"];
        assert.ok(Date.parse(state?.nextAttemptAt ?? "") > started, "failure leaves a retry window");
        assert.deepEqual((await loadTranscript(dir, bound.id)).map((message) => message.content), ["FAILURE-CHAT-UNTOUCHED"]);
      } finally {
        routine.stop();
      }
    }));

  it("skips stale, missing and mid-run deleted targets without running or notifying", () =>
    withDir("kou-todo-review-targets-", async (dir) => {
      const bound = createSession(dir, "Work");
      const base = routineSetupDeps(dir, {});
      let runs = 0;
      let deleteTarget = false;
      const notifications: Array<{ text: string; sessionId: string }> = [];
      const reviewer = createTodoReviewer({
        dataDir: dir,
        policy: policyFor(dir),
        channels: [],
        modelFor: () => ({ model: "test/model", fallback: "" }),
        getRoutineTools: () => ({}),
        buildSystem: async () => "system",
        createProviderFor: base.createProviderFor,
        notify: async (text, target) => {
          notifications.push({ text, sessionId: target.sessionId });
          return { status: "delivered" };
        },
        runOnce: (async (opts: { tools: Record<string, unknown> }) => {
          runs += 1;
          if (deleteTarget) deleteSession(dir, bound.id);
          await runTool(opts.tools["send_message"], { text: "Must not be delivered." });
          return { text: "" };
        }) as never,
      });
      const message = (sessionId: string): Incoming => ({
        id: "review-1",
        user: "me",
        channel: "console",
        text: "Review t-1.",
        sessionId,
      });
      const skipped = { delivered: false, queued: false, silent: true };

      assert.deepEqual(await reviewer(message(bound.id), async () => false), skipped);
      assert.deepEqual(await reviewer(message("synthetic-missing-session"), async () => true), skipped);
      assert.deepEqual([runs, notifications.length], [0, 0]);

      deleteTarget = true;
      assert.deepEqual(await reviewer(message(bound.id), async () => true), skipped);
      assert.equal(runs, 1);
      assert.deepEqual(notifications, []);
    }));

  it("runs a review while its chat turn is busy and keeps separate chats independent", () =>
    withDir("kou-todo-review-busy-", async (dir) => {
      const alpha = createSession(dir, "Alpha");
      const beta = createSession(dir, "Beta");
      await saveDue(dir, [
        dueItem("t-1", alpha.id, "Alpha task"),
        dueItem("t-2", beta.id, "Beta task"),
      ]);
      const delivered: Array<{ text: string; sessionId?: string }> = [];
      let releaseTurn!: () => void;
      const heldTurn = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      let turnStarted = false;
      let chatRuns = 0;
      const gateway = new Gateway({
        channels: [new TestChannel()],
        handle: async () => {
          chatRuns += 1;
          turnStarted = true;
          await heldTurn;
          return "chat finished";
        },
      });
      const turn = gateway.incoming({ id: "busy-1", user: "me", channel: "console", text: "hold this chat", sessionId: alpha.id });
      await until(() => turnStarted, 2_000);

      let releaseAlpha!: () => void;
      const heldAlpha = new Promise<void>((resolve) => {
        releaseAlpha = resolve;
      });
      let alphaStarted = false;
      const routine = await setupRoutine(routineSetupDeps(dir, {
        gateway,
        channels: [{ name: "push", receive: () => undefined,
          send: async (out: { text: string; sessionId?: string }) => {
            delivered.push({ text: out.text, ...(out.sessionId !== undefined ? { sessionId: out.sessionId } : {}) });
          },
        }],
        runOnce: (async (opts: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          const prompt = String(opts.messages[0]?.content ?? "");
          if (prompt.includes("t-1")) {
            alphaStarted = true;
            await heldAlpha;
            await runTool(opts.tools["send_message"], { text: "Alpha review done" });
          } else {
            await runTool(opts.tools["send_message"], { text: "Beta review done" });
          }
          return { text: "" };
        }) as never,
      }));
      try {
        await until(() => delivered.some((entry) => entry.sessionId === beta.id), 6_000);
        await until(() => alphaStarted, 6_000);
        assert.deepEqual(
          delivered.map((entry) => [entry.sessionId, entry.text]),
          [[beta.id, "Beta review done"]],
          "Beta completes while Alpha's review waits",
        );
        assert.equal(gateway.isBusy(alpha.id), true, "Alpha's chat turn is still busy");
        releaseAlpha();
        await until(() => delivered.some((entry) => entry.sessionId === alpha.id), 6_000);
        assert.deepEqual(delivered.map((entry) => entry.sessionId), [beta.id, alpha.id]);
        assert.equal(gateway.isBusy(alpha.id), true, "the review delivered without waiting for the busy chat turn");
        releaseTurn();
        await turn;
        assert.equal(chatRuns, 1);
      } finally {
        releaseAlpha();
        releaseTurn();
        routine.stop();
        gateway.close();
      }
    }));

  it("binds a review tool approval to the linked chat and delivers after approval", () =>
    withDir("kou-todo-review-approval-", async (dir) => {
      const bound = createSession(dir, "Work");
      const other = createSession(dir, "Other");
      await saveDue(dir, [dueItem("t-1", bound.id, "Approval task")]);
      const pushDeliveries: Array<{ text: string; sessionId?: string }> = [];
      const approvals: Array<{ tool: string; sessionId?: string; signal?: AbortSignal }> = [];
      const push = {
        name: "push",
        receive: () => undefined,
        send: async (out: { text: string; sessionId?: string }) => {
          pushDeliveries.push({ text: out.text, ...(out.sessionId !== undefined ? { sessionId: out.sessionId } : {}) });
        },
        requestApproval: async (_user: string, req: { tool: string }, signal?: AbortSignal, sessionId?: string) => {
          approvals.push({
            tool: req.tool,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          return "once" as const;
        },
      };
      const routine = await setupRoutine(routineSetupDeps(dir, {
        policy: new Policy({ dataDir: dir, toolRules: { send_message: "ask" } }),
        channels: [push],
        runOnce: (async (opts: { tools: Record<string, unknown> }) => {
          const result = await runTool(opts.tools["send_message"], { text: "Approved synthetic reminder." });
          assert.equal(result["staged"], true);
          return { text: "" };
        }) as never,
      }));
      try {
        await until(() => pushDeliveries.length === 1, 6_000);
        assert.equal(approvals.length, 1);
        assert.deepEqual([approvals[0]?.tool, approvals[0]?.sessionId], ["send_message", bound.id]);
        assert.ok(approvals[0]?.signal !== undefined, "the approval receives the review signal");
        assert.deepEqual(pushDeliveries, [{ text: "Approved synthetic reminder.", sessionId: bound.id }]);
        assert.equal(pushDeliveries.some((entry) => entry.sessionId === other.id), false);
      } finally {
        routine.stop();
      }
    }));
});

