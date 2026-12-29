// An official client keeps its own loop; the harness still runs the tools and decides when the turn ends.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stepCountIs, tool, zodSchema } from "ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import { withUsageCapture } from "../usage.js";
import type { LanguageModel, ModelMessage, ToolSet } from "ai";
import { z } from "zod";
import { withFallback } from "../fallback.js";
import { runContinue, runOnce } from "../loop.js";
import { nativeError, type NativeClient, type NativeEvent, type NativeRequest, type NativeToolResult } from "./client.js";
import { SupersededInterrupt } from "../../gateway/gateway-notices.js";
import { withProviderSessionKey } from "../../tools/run-scope.js";
import { nativeModel } from "./model.js";

type Call = NativeEvent[] | Error;

function fakeClient(calls: Call[], resumes = false) {
  const seen = { started: [] as NativeRequest[], answered: [] as NativeToolResult[][], resumed: [] as unknown[], closed: 0, asked: 0, cut: 0 };
  const client: NativeClient = {
    id: "claude",
    label: "Example client",
    status: async () => ({ installed: true, signedIn: true }),
    models: async () => [],
    limits: async () => ({ windows: [] }),
    start(request) {
      seen.started.push(request);
      let closed = false;
      let stop: (() => void) | undefined;
      return {
        async *read() {
          const call = calls[seen.asked++] ?? [];
          if (call instanceof Error) throw call;
          yield* call;
          if (call.at(-1)?.type !== "finish") await new Promise<void>((resolve) => { stop = resolve; });
        },
        answer: (results) => { seen.answered.push(results); },
        ...(resumes ? { resume: (added, results) => { seen.resumed.push([added.map((m) => m.role), results.map((r) => r.id)]); return !closed; }, interrupt: () => { seen.cut += 1; stop?.(); return true; } } : {}),
        close: () => { stop?.(); if (!closed) { closed = true; seen.closed += 1; } },
      };
    },
  };
  return { seen, model: nativeModel(client, "example-model") as LanguageModel };
}

const lookUp = tool({ description: "look up", inputSchema: zodSchema(z.object({ q: z.string() })), execute: async ({ q }) => `found ${q}` });
const askTool = (id: string, q: string): NativeEvent => ({ type: "tool-call", id, name: "look_up", input: JSON.stringify({ q }) });
const messages = [{ role: "user" as const, content: "hello" }];

describe("an official client as a model", () => {
  it("answers the waiting client instead of starting it again", async () => {
    const { seen, model } = fakeClient([
      [{ type: "reasoning", delta: "hm" }, { type: "text", delta: "let me see" }, askTool("a", "one"), askTool("b", "two"), { type: "finish", reason: "tool-calls" }],
      [{ type: "text", delta: "do" }, { type: "text", delta: "ne" }, { type: "finish", reason: "stop" }],
    ]);
    const result = await runOnce({ model, messages, system: "sys", tools: { look_up: lookUp }, stopWhen: stepCountIs(5) });
    assert.equal(result.text, "done");
    assert.equal(seen.started.length, 1);
    assert.equal(seen.started[0]?.system, "sys");
    assert.deepEqual(seen.started[0]?.messages.map((m) => m.role), ["user"]);
    assert.deepEqual(seen.answered[0]?.map((r) => [r.id, r.output.type === "text" ? r.output.value : ""]), [["a", "found one"], ["b", "found two"]]);
    assert.equal(seen.closed, 1);
  });

  it("closes the waiting client when the harness ends the turn after a tool", async () => {
    const { seen, model } = fakeClient([[askTool("a", "one"), { type: "finish", reason: "tool-calls" }], [{ type: "text", delta: "extra" }, { type: "finish", reason: "stop" }]]);
    let delivered = false;
    const send = tool({ inputSchema: zodSchema(z.object({ q: z.string() })), execute: async () => { delivered = true; return "sent"; } });
    await runOnce({ model, messages, tools: { look_up: send }, stopWhen: () => delivered });
    assert.deepEqual([seen.asked, seen.answered.length, seen.closed], [1, 0, 1]);
  });

  it("goes on with the open client while a chat only grows, and starts again when its history changes", async () => {
    const call: NativeEvent[] = [{ type: "text", delta: "I look" }, askTool("a", "one"), { type: "finish", reason: "tool-calls" }];
    const { seen, model } = fakeClient([call, [{ type: "text", delta: "done" }, { type: "finish", reason: "stop" }], call, call, call], true);
    const turn = (history: ModelMessage[], key = "chat:example") => withProviderSessionKey(key, async () => {
      const { steps } = await runOnce({ model, messages: history, tools: { look_up: lookUp }, stopWhen: stepCountIs(1) });
      return [...history, ...steps.at(-1)!.response.messages];
    });
    const more = { role: "user" as const, content: "and now?" };
    const first = await turn(messages);
    const second = await turn([...first, more]);
    await turn([...second, more]);
    assert.deepEqual([seen.started.length, seen.closed, seen.resumed], [1, 0, [[["user"], ["a"]], [["user"], []]]]);
    await turn([{ role: "user", content: "a summary" }, more]);
    assert.deepEqual([seen.started.length, seen.closed], [2, 1], "a conversation that was summarized is another one");
    await turn(messages, "worker:example");
    assert.deepEqual([seen.started.length, seen.closed], [3, 2], "work that nobody continues leaves nothing open");
  });

  it("writes a summary inside the open conversation, between turns or in the middle of one, without letting it act", async () => {
    const call: NativeEvent[] = [askTool("a", "one"), { type: "finish", reason: "tool-calls" }];
    const summary: NativeEvent[] = [{ type: "text", delta: "a summary" }, { type: "finish", reason: "stop" }];
    const { seen, model } = fakeClient([call, call, summary, call, summary, [{ type: "text", delta: "done" }, { type: "finish", reason: "stop" }]], true);
    const summarize = async (tools: ToolSet) => (await runContinue({ model, messages, nudge: "summarize", tools })).text;
    await withProviderSessionKey("chat:example", async () => {
      await runOnce({ model, messages, tools: { look_up: lookUp }, stopWhen: stepCountIs(1) });
      assert.equal(await summarize({ look_up: lookUp }), "a summary");
    });
    assert.deepEqual([seen.started.length, seen.closed, seen.resumed], [1, 1, [[["user"], ["a"]]]]);
    assert.equal(seen.answered[0]?.[0]?.output.type, "error-text", "a call in the summary is refused");
    let found = "";
    const long = tool({ description: "look up", inputSchema: zodSchema(z.object({ q: z.string() })), execute: async () => { found = await summarize({ look_up: lookUp }); return "found"; } });
    await withProviderSessionKey("worker:example", () => runOnce({ model, messages, tools: { look_up: long }, stopWhen: stepCountIs(2) }));
    assert.deepEqual([found, seen.started.length, seen.resumed.length, seen.closed], ["a summary", 3, 2, 3], "the task goes on with another client");
  });

  it("counts one call for an answer that asks for its tools one by one", () => withDir("kou-native-usage-", async (dir) => {
    const usage = { inputTokens: { total: 9, noCache: 9, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const { model } = fakeClient([
      [askTool("a", "one"), { type: "finish", reason: "tool-calls", usage }], [askTool("b", "two"), { type: "finish", reason: "tool-calls" }],
      [{ type: "text", delta: "done" }, { type: "finish", reason: "stop", usage }],
    ]);
    await runOnce({ model: withUsageCapture(model, { dataDir: dir, provider: "example", modelId: "big" }), messages, tools: { look_up: lookUp } });
    assert.equal(readFileSync(join(dir, "usage.jsonl"), "utf8").trim().split("\n").length, 2);
  }));

  it("stops a chat that a new message cuts without losing its client, and closes what was cut for another reason", async () => {
    const more = { role: "user" as const, content: "and now?" };
    const done: NativeEvent[] = [{ type: "text", delta: "done" }, { type: "finish", reason: "stop" }];
    for (const [reason, key, kept] of [[new SupersededInterrupt(), "chat:example", true], [new Error("no activity"), "chat:example", false], [new SupersededInterrupt(), "worker:example", false]] as const) {
      const { seen, model } = fakeClient([[{ type: "text", delta: "I am writ" }], done, [askTool("a", "one"), { type: "finish", reason: "tool-calls" }], done], true);
      const stop = new AbortController();
      const slow = tool({ inputSchema: zodSchema(z.object({ q: z.string() })), execute: async () => { setImmediate(() => cut.abort(reason)); await new Promise((resolve) => cut.signal.addEventListener("abort", resolve, { once: true })); return "late"; } });
      let cut = stop;
      const ask = (history: ModelMessage[]) => withProviderSessionKey(key, () => runOnce({ model, messages: history, tools: { look_up: slow }, stopWhen: stepCountIs(2), abortSignal: cut.signal }));
      setTimeout(() => stop.abort(reason), 50);
      await assert.rejects(ask(messages));
      cut = new AbortController();
      await ask([...messages, more]);
      assert.deepEqual([seen.started.length, seen.cut, seen.resumed], kept ? [1, 1, [[["user"], []]]] : [2, 0, []]);
      if (!kept) continue;
      const history: ModelMessage[] = [...messages, more, { role: "assistant", content: "done" }, more];
      await assert.rejects(ask(history));
      cut = new AbortController();
      await ask([...history, more]);
      assert.deepEqual([seen.started.length, seen.cut, seen.resumed.at(-1)], [1, 1, [["user"], ["a"]]], "a client that waits for a tool has nothing to stop");
    }
  });

  it("closes the client when the person stops the turn while a tool runs", async () => {
    const { seen, model } = fakeClient([[askTool("a", "one"), { type: "finish", reason: "tool-calls" }]]);
    const stop = new AbortController();
    const slow = tool({ inputSchema: zodSchema(z.object({ q: z.string() })), execute: async (_input, { abortSignal }) => {
      setImmediate(() => stop.abort());
      await new Promise((resolve) => abortSignal?.addEventListener("abort", resolve, { once: true }));
      return "late";
    } });
    await runOnce({ model, messages, tools: { look_up: slow }, abortSignal: stop.signal }).catch(() => undefined);
    assert.deepEqual([seen.asked, seen.closed], [1, 1]);
  });

  it("goes to the backup at once when the plan has no quota left, and tries again when it is only busy", async () => {
    for (const [failure, tries] of [["limit", 1], ["overloaded", 3]] as const) {
      const { seen, model } = fakeClient(Array.from({ length: 5 }, () => nativeError("claude", failure, failure)));
      const used: string[] = [];
      const done = await withFallback({ primary: "main", fallback: "backup", backoffMs: 0, run: async (ref) => {
        used.push(ref);
        return ref === "backup" ? "answer" : (await runOnce({ model, messages })).text;
      } });
      assert.equal(done.usedFallback, true);
      assert.equal(used.filter((ref) => ref === "main").length, tries);
      assert.equal(seen.closed, tries);
    }
  });
});
