// Subagent delivery: one parent turn per tagged result across a stall and a channel outage.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { runExecute, until, withEnv } from "../../testing/toolkit.js";
import { Gateway } from "../../gateway/index.js";
import { TestChannel } from "../../testing/channel.js";
import { Policy } from "../../tools/policy.js";
import { createBaseTools, createDelegateTaskTool } from "../../tools/registry.js";
import { listPendingSubagentResults, loadTranscript, recordPendingSubagentResult, removePendingSubagentResult, Session } from "../../session/index.js";
import { DELEGATION_SYSTEM, filterDelegateTaskTools } from "../../subagents/delegate-task.js";
import { createSubagentDelivery } from "../../subagents/delivery.js";
import { log } from "../../logger.js";
import { createHandleTurn } from "./turn.js";
import { depsFor, textStream, toolCallStream } from "./turn-test-helpers.js";

describe("turn flow", () => {
  it("opens one parent turn per tagged subagent result after a stalled turn and a channel outage", (t) =>
    withEnv({ KOU_TURN_INACTIVITY_MS: "4000" }, () => withDir("kou-flow-subagent-", async (dir) => {
      const replies = ["subagent answer", ""];
      let callCount = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => ({ stream: callCount++ === 0
          ? toolCallStream("todo", { action: "list" }, "tool-calls", "draft before tools")
          : textStream(replies.shift() ?? "") }),
      });
      const policy = new Policy({ dataDir: dir });
      const offered = createBaseTools({ dataDir: dir, policy, sendRef: { used: false, silent: false }, reactRef: {} });
      const tools = filterDelegateTaskTools({ ...offered, wait_for_responses: offered["read"]! });
      const child = createHandleTurn({ ...depsFor(dir, model), tools, skipProject: true, systemSuffix: DELEGATION_SYSTEM, subagent: true });
      const parentModel = new MockLanguageModelV3({
        doStream: async () => ({ stream: toolCallStream("send_message", { kind: "message", text: "[SILENT]" }, "stop", "seen by parent") }),
      });
      const parent = createHandleTurn(depsFor(dir, parentModel));
      const notices: string[] = [];
      const retries = new AbortController();
      const errors: string[] = [];
      t.mock.method(log, "error", (message: string) => { errors.push(message); });
      const now = Date.now;
      let elapsed = 0;
      t.mock.method(Date, "now", () => now() + elapsed);
      let available = true, released = 0, scheduled = 0, resets = 0;
      let first: { id: string } | undefined;
      let releaseClose!: () => void;
      const closing = new Promise<void>((resolve) => { releaseClose = resolve; });
      const channel = Object.assign(new TestChannel(), {
        resetProgress: () => {
          if (!available) throw new Error("channel unavailable");
          return ++resets === 2 ? closing : undefined;
        },
      });
      const gateway = new Gateway({
        channels: [channel],
        session: new Session({ dataDir: dir, agentId: "kou" }),
        handle: async (prompt, ctx) => {
          if (prompt === "inspect in the background") {
            first = await runExecute(tool, { action: "start", prompt: "inspect" }) as { id: string };
            return "delegating";
          }
          assert.match(prompt, /^\[subagent notice\]/);
          const history = await loadTranscript(dir, "kou");
          const tag = /\[subagent-result:[^\]]+\]/.exec(prompt)?.[0];
          assert.ok(tag);
          const notice = history.find((message) => message.content.includes(tag));
          assert.equal(notice?.role, "assistant");
          assert.equal(notice?.name, "delegate_task");
          const output = await withEnv({ KOU_MAX_ITERATIONS: "1" }, () => parent(prompt, ctx));
          notices.push(notice!.content);
          return output;
        },
      });
      const tool = createDelegateTaskTool({ dataDir: dir, policy }, {
        activeTools: tools,
        handleTurn: child,
        onResult: createSubagentDelivery({
          persist: (message, notice, sessionId) => recordPendingSubagentResult(dir, sessionId, notice, message),
          schedule: (message) => { scheduled += 1; return gateway.schedule(message); },
          target: () => ({ channel: "console", user: "me" }),
          release: async (notice, sessionId) => { await removePendingSubagentResult(dir, sessionId, notice); released += 1; },
          retry: { signal: retries.signal, delayMs: 30 },
        }),
      });
      const initialResult = gateway.incoming({ id: "request", channel: "console", user: "me", text: "inspect in the background" }).catch((err: unknown) => err);
      try {
        await until(() => resets === 2 && scheduled === 1, 5_000);
        assert.equal(resets, 2, "the earlier turn is stalled while closing progress");
        assert.equal(scheduled, 1, "the subagent already queued its result");
        process.env["KOU_TURN_INACTIVITY_MS"] = "10000";
        assert.ok(first?.id);
        assert.equal(parentModel.doStreamCalls.length, 0, "the notice waits while the previous turn holds the slot");
        elapsed = 4000;
        await until(() => released === 1, 5_000);
        assert.equal(notices.length, 1, "the parent wakes without another user message");
        assert.equal(parentModel.doStreamCalls.length, 1);
        assert.match(JSON.stringify(parentModel.doStreamCalls[0]?.prompt), /subagent answer/);
        assert.match(String(await initialResult), /no activity/);
        available = false;
        await runExecute(tool, { action: "send", sessionId: first.id, prompt: "check again" });
        await until(() => errors.some((line) => line.includes("left pending: channel unavailable")));
        assert.deepEqual((await listPendingSubagentResults(dir, "kou")).map((notice) => notice.id), [first.id]);
        assert.equal(parentModel.doStreamCalls.length, 1);
        available = true;
        await until(() => released === 2, 5_000);
        assert.equal(parentModel.doStreamCalls.length, 2, "the recovered notice opens exactly one turn");
        assert.deepEqual(await listPendingSubagentResults(dir, "kou"), []);
        await gateway.drain();
        assert.match(notices[0] ?? "", /subagent answer/);
        assert.doesNotMatch(notices[0] ?? "", /draft before tools/);
        assert.match(notices[1] ?? "", /finished without a result/);
        const transcript = await loadTranscript(dir, "kou");
        assert.deepEqual(transcript.filter((message) => message.role === "user").map((message) => message.content), ["inspect in the background"]);
        assert.equal(transcript.filter((message) => message.name === "delegate_task").length, 2);
        assert.equal(model.doStreamCalls.length, 3, "final text closes each child turn without a chat nudge");
        for (const call of model.doStreamCalls) {
          const names = call.tools?.map((candidate) => candidate.name) ?? [];
          assert.ok(names.includes("read"));
          for (const name of ["send_message", "clarify", "wait_for_responses"]) assert.ok(!names.includes(name), name);
        }
      } finally {
        retries.abort();
        releaseClose();
        gateway.close();
        await gateway.drain();
      }
    })));
});
