// Turn compaction: post-turn summary ordering and middle compaction at the threshold.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { until, withEnv } from "../../testing/toolkit.js";
import { Gateway } from "../../gateway/index.js";
import { TestChannel } from "../../testing/channel.js";
import { createCompactionSummarizer, preflightCompaction } from "../../session/compaction.js";
import { currentProviderSessionKey } from "../../llm/provider-fetch.js";
import { appendMessages, getOrCreateMeta, loadSummaryBody, loadTranscript, Session } from "../../session/index.js";
import { createHandleTurn } from "./turn.js";
import { USAGE, depsFor, parts, textStream, toolCallStream } from "./turn-test-helpers.js";

describe("turn flow", () => {
  it("closes the turn before compaction and saves or discards the summary by its outcome", () =>
    withEnv({ FALLBACK_MODEL: "" }, async () => {
      for (const outcome of ["below threshold", "saved", "truncated"]) {
        await withDir("kou-post-turn-compact-", async (dir) => {
          let releaseSummary!: () => void;
          const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
          const summaryAttempts = outcome === "truncated" ? 2 : 1;
          let summariesServed = 0;
          const model: MockLanguageModelV3 = new MockLanguageModelV3({
            doStream: async () => {
              if (model.doStreamCalls.length > 1 && summariesServed < summaryAttempts) {
                summariesServed += 1;
                await summaryGate;
                if (outcome === "truncated") return { stream: parts([
                  { type: "stream-start", warnings: [] },
                  { type: "finish", usage: USAGE, finishReason: { unified: "length", raw: "length" } },
                ]) };
                return { stream: textStream("# Goal\nSaved context from the previous turn") };
              }
              return { stream: toolCallStream("send_message", { kind: "message", text: "Delivered" }, "stop",
                outcome !== "below threshold" ? " detail".repeat(3_000) : "") };
            },
            doGenerate: async () => { throw new Error("no call asks for a finished answer: everything streams"); },
          });
          const deps = depsFor(dir, model);
          const summarize = createCompactionSummarizer({ getModel: () => deps.resolveModel().model, getModelError: () => deps.resolveModel().modelError, modelFor: () => deps.createProviderFor().model });
          const summaryKeys: Array<string | undefined> = [];
          const channel = new TestChannel();
          const gateway = new Gateway({
            channels: [channel],
            session: new Session({ dataDir: dir, agentId: "kou" }),
            handle: createHandleTurn({
              ...deps, skipProject: true, resolveModel: () => ({ ...deps.resolveModel(), contextWindowOverride: 15_000 }),
              summarize: (span, previous, signal, context) => {
                summaryKeys.push(currentProviderSessionKey());
                return summarize(span, previous, signal, context);
              },
            }),
          });
          await appendMessages(dir, "kou", Array.from({ length: 24 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "assistant", content: `Old turn ${i}${" history".repeat(190)}`,
          })));
          const message = (text: string) => ({ id: text, user: "me", channel: "console", text });
          try {
            await gateway.incoming(message("First request"));
            assert.equal(channel.sent[0]?.text, "Delivered");
            assert.equal(model.doStreamCalls.length, 1, "the turn returned before a summary call");
            if (outcome === "below threshold") {
              await gateway.drain();
              assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 0);
              return;
            }
            await until(() => model.doStreamCalls.length === 2);
            assert.ok(summaryKeys.length >= 1 && summaryKeys.every((key) => key === "chat:kou"),
              "post-turn compaction keeps the chat cache identity outside the turn scope");
            const request = model.doStreamCalls[0]!;
            const summary = model.doStreamCalls[1]!;
            assert.deepEqual(summary.prompt.slice(0, -1), request.prompt, "the provider sees the same prompt prefix");
            assert.deepEqual(summary.tools, request.tools, "the provider sees the same tool schemas");
            assert.equal(summary.toolChoice?.type, "none");
            const next = outcome === "saved" ? gateway.incoming(message("Next request")) : gateway.schedule(message("Next request"));
            await setImmediate();
            assert.equal(model.doStreamCalls.length, 2, "the next message does not start while the summary is pending");
            assert.ok(!(await loadTranscript(dir, "kou")).some((m) => m.content === "Next request"));
            assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 0);
            releaseSummary();
            await next;
            await gateway.drain();
            assert.equal(channel.sent[1]?.text, "Delivered");
            assert.ok((await getOrCreateMeta(dir, "kou")).cursor > 0);
            if (outcome === "saved") assert.match(JSON.stringify(model.doStreamCalls[2]?.prompt[0]), /Saved context from the previous turn/);
            else assert.doesNotMatch(JSON.stringify(model.doStreamCalls[2]?.prompt[0]), /Saved context from the previous turn/);
          } finally {
            releaseSummary();
            await gateway.drain();
          }
        });
      }
    }));

  it("summarizes a conversation with images over its own cached request", async () => {
    const model = new MockLanguageModelV3({ doStream: async () => ({ stream: textStream("# Goal\nCheck the page") }) });
    const summarize = createCompactionSummarizer({ getModel: () => "test/model", getModelError: () => undefined, modelFor: () => model as never });
    const image = { type: "file" as const, data: { type: "data" as const, data: new Uint8Array(400_000) }, mediaType: "image/png" };
    await summarize([{ role: "user", content: "look" }], "", undefined, {
      model: "test/model", system: "S", reasoning: undefined, contextWindow: 200_000, spanLength: 1,
      messages: [{ role: "user", content: [{ type: "text", text: "look" }, image] }],
    });
    assert.match(JSON.stringify(model.doStreamCalls[0]?.prompt[1]), /"type":"file"/, "image bytes do not count as text");
  });

  it("summarizes the middle at the threshold, saves what it must, and discards a cut summary", () =>
    withDir("kou-flow-compact-", async (dir) => {
      await appendMessages(dir, "kou", Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i + 1}` })));
      const seen: number[] = [];
      const res = await preflightCompaction({
        dataDir: dir, agentId: "kou", system: "S", windowSize: 1,
        summarize: async (w) => { seen.push(w.length); return "# Goal\ng\n# Constraints\nc\n# Resolved\nr\n# Pending\np\n# Key Data\nd"; },
      });
      assert.equal(res.compacted, true);
      assert.deepEqual(seen, [3], "the middle is summarized and the tail is kept");
      assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 3);
      const body = await loadSummaryBody(dir, "kou");
      for (const section of ["# Goal", "# Constraints", "# Resolved", "# Pending", "# Key Data"]) assert.ok(body.includes(section), section);
      await appendMessages(dir, "kou", [{ role: "user", content: "late 1" }, { role: "assistant", content: "late 2" }]);
      const cut = await preflightCompaction({
        dataDir: dir, agentId: "kou", system: "S", windowSize: 1,
        summarize: async () => { throw new Error("summarizer output unusable (length)"); },
      });
      assert.equal(cut.compacted, false, "a cut summary does not compact");
      assert.equal(await loadSummaryBody(dir, "kou"), body, "a cut summary is never saved half");
      assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 3, "the pending span stays pending");
    }));
});
