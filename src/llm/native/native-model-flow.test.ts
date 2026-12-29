// An official client keeps its own loop; the harness still runs the tools and decides when the turn ends.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stepCountIs, tool, zodSchema } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { withFallback } from "../fallback.js";
import { runOnce } from "../loop.js";
import { nativeError, type NativeClient, type NativeEvent, type NativeRequest, type NativeToolResult } from "./client.js";
import { nativeModel } from "./model.js";

type Call = NativeEvent[] | Error;

function fakeClient(calls: Call[]) {
  const seen = { started: [] as NativeRequest[], answered: [] as NativeToolResult[][], closed: 0, asked: 0 };
  const client: NativeClient = {
    id: "claude",
    label: "Example client",
    status: async () => ({ installed: true, signedIn: true }),
    models: async () => [],
    limits: async () => ({ windows: [] }),
    start(request) {
      seen.started.push(request);
      let closed = false;
      return {
        async *read() {
          const call = calls[seen.asked++] ?? [];
          if (call instanceof Error) throw call;
          yield* call;
        },
        answer: (results) => { seen.answered.push(results); },
        close: () => { if (!closed) { closed = true; seen.closed += 1; } },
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
