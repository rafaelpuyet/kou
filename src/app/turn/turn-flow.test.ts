// The turn flow: prompt order, rounds, cuts, backup and profiles.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonSchema, simulateReadableStream, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { withEnv } from "../../testing/toolkit.js";
import { Gateway } from "../../gateway/index.js";
import { TestChannel } from "../../testing/channel.js";
import type { TurnStatus } from "../../gateway/channel.js";
import { PushChannel } from "../../gateway/push/channel.js";
import { Policy } from "../../tools/policy.js";
import { createBaseTools } from "../../tools/registry.js";
import { appendMessages, loadTranscript, Session } from "../../session/index.js";
import { createHandleTurn } from "./turn.js";
import { USAGE, collector, depsFor, errorStream, parts, textStream, toolCallStream } from "./turn-test-helpers.js";

describe("turn flow", () => {
  it("draws a card after reading the rules in the preceding model step of the same turn", () =>
    withDir("kou-flow-view-", async (dir) => {
      const model = new MockLanguageModelV3({
        doStream: async () => {
          switch (model.doStreamCalls.length) {
            case 1: return { stream: toolCallStream("widget", { action: "rules" }) };
            case 2: return { stream: toolCallStream("widget", { action: "show", title: "Options", code: "<p>A or B</p>" }) };
            default: return { stream: toolCallStream("send_message", { kind: "message", text: "A costs less." }) };
          }
        },
      });
      const deps = depsFor(dir, model);
      deps.tools["widget"] = createBaseTools({ dataDir: dir, policy: new Policy({ dataDir: dir }) })["widget"]!;
      const delivered: string[] = [];
      const progress: Array<{ tool: string }> = [];
      await createHandleTurn(deps)("Compare the options", {
        user: "owner", signal: new AbortController().signal,
        showView: ({ title }) => { delivered.push(title); },
        deliver: collector(delivered),
        onProgress: (event) => progress.push(event),
      });
      assert.deepEqual(delivered, ["Options", "A costs less."]);
      assert.equal(progress.some((event) => event.tool === "widget"), false, "widget progress rows are not emitted");
    }));

  it("shares the round cap across a failed attempt and a continuation, then records one content-free result", () =>
    withEnv({ FALLBACK_MODEL: "", KOU_RETRY_BACKOFF_MS: "0", KOU_MAX_ITERATIONS: "4" }, () =>
      withDir("kou-flow-rounds-", async (dir) => {
        await appendMessages(dir, "kou", [{ role: "assistant", content: "PRIOR" }]);
        const model = new MockLanguageModelV3({
          doStream: async ({ prompt, toolChoice }) => {
            const last = JSON.stringify(prompt.at(-1));
            switch (model.doStreamCalls.length) {
              case 1: return { stream: toolCallStream("inspect", {}) };
              case 2: return { stream: errorStream(new Error("stream disconnected")) };
              case 3: return { stream: textStream("private draft") };
              case 4:
                assert.match(last, /Your turn is still open/);
                return { stream: toolCallStream("inspect", {}) };
              default:
                assert.match(last, /maximum number of tool-calling iterations/);
                assert.deepEqual(toolChoice, { type: "none" }, "the summary call cannot act");
                return { stream: textStream("private summary") };
            }
          },
        });
        const deps = depsFor(dir, model);
        deps.tools["inspect"] = tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => "private result" });
        const push = new PushChannel({ dataDir: dir, printPairing: false });
        const gateway = new Gateway({ channels: [push], session: new Session({ dataDir: dir, agentId: "kou" }),
          metricsDir: dir, handle: createHandleTurn(deps) });
        const outgoing = await gateway.incoming({ id: "request", messageId: 42, user: "owner", channel: "push", text: "private request" });
        assert.equal(outgoing.text, "private summary");
        assert.equal(model.doStreamCalls.length, 5);
        const prompt = model.doStreamCalls[0]?.prompt ?? [];
        assert.deepEqual(prompt.map((m) => m.role), ["system", "assistant", "user"], "system, history, then the new message");
        assert.match(JSON.stringify(prompt[1]?.content), /PRIOR/, "the stored history rides before the new message");
        assert.match(JSON.stringify(prompt[2]?.content), /\[msg:42\] private request/, "the message carries its reply target once");
        assert.ok(model.doStreamCalls[0]?.tools?.some((candidate) => candidate.name === "send_message"));
        assert.ok((await loadTranscript(dir, "kou")).some((message) => message.content === "private summary"));
        const raw = await readFile(join(dir, "metrics.jsonl"), "utf8");
        const lines = raw.trimEnd().split("\n");
        assert.equal(lines.length, 1);
        assert.doesNotMatch(raw, /private/);
        const { at, startedAt, endedAt, turnId, ...result } = JSON.parse(lines[0]!);
        const statuses = push.events.since(0).filter((event) => event.kind === "turn-status");
        const started = statuses[0];
        assert.ok(started?.kind === "turn-status" && started.turnId === turnId && at === endedAt && Date.parse(endedAt) >= Date.parse(startedAt));
        assert.ok(statuses.some((event) => event.kind === "turn-status" && event.state === "running" && event.phase === "retrying" && event.detail === "primary"), "the retry names the main model");
        assert.deepEqual(result, { channel: "push", user: "owner", steps: 5, toolCalls: 2,
          bubbles: 0, delivered: false, reason: "limit", model: "test/model" });
      })));

  it("keeps a turn alive while the model is still streaming one long step", () =>
    withEnv({ KOU_TURN_INACTIVITY_MS: "1200" }, () =>
      withDir("kou-flow-long-", async (dir) => {
        const chunks = [
          { type: "stream-start", warnings: [] }, { type: "text-start", id: "t0" },
          ...Array.from({ length: 12 }, () => ({ type: "text-delta", id: "t0", delta: "word " })),
          { type: "text-end", id: "t0" }, { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "stop" } },
        ];
        let steps = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => ({ stream: ++steps === 1
            ? simulateReadableStream({ chunks, chunkDelayInMs: 140 }) as never
            : toolCallStream("send_message", { kind: "message", text: "Finished." }) }),
        });
        const channel = new TestChannel();
        const gateway = new Gateway({ channels: [channel], handle: createHandleTurn(depsFor(dir, model)) });
        await gateway.incoming({ id: "long", channel: channel.name, user: "owner", text: "Write a long text" });
        assert.deepEqual(channel.sent.map((out) => out.text), ["Finished."]);
        gateway.close();
      })));

  it("resumes a cut tool input with the completed effect in context and in the transcript", () =>
    withEnv({ KOU_MAX_ITERATIONS: "5" }, () => withDir("kou-resume-", async (dir) => {
      let effects = 0;
      const model = new MockLanguageModelV3({
        doStream: async ({ prompt }) => {
          if (model.doStreamCalls.length === 2) return { stream: parts([
            { type: "stream-start", warnings: [] },
            { type: "tool-input-start", id: "next", toolName: "send_message" },
            { type: "tool-input-delta", id: "next", delta: "{" },
            { type: "finish", usage: USAGE, finishReason: { unified: "length", raw: "length" } },
          ]) };
          return { stream: JSON.stringify(prompt).includes("effect confirmed")
            ? toolCallStream("send_message", { kind: "message", text: "done" })
            : toolCallStream("apply", {}) };
        },
      });
      const deps = depsFor(dir, model);
      deps.tools["apply"] = tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => { effects++; return "effect confirmed"; } });
      const result = await createHandleTurn(deps)("apply", { user: "me", signal: new AbortController().signal, deliver: async () => undefined });
      assert.equal(effects, 1);
      assert.equal(result.messages?.filter((m) => m.content.includes("effect confirmed")).length, 1);
    })));

  it("fails the turn with the real reason when a continuation or a tool throws", () =>
    withEnv({ FALLBACK_MODEL: "", KOU_RETRY_BACKOFF_MS: "0", KOU_MAX_ITERATIONS: "20" }, () =>
      withDir("kou-turn-failures-", async (dir) => {
        const initial: MockLanguageModelV3 = new MockLanguageModelV3({
          doStream: async () => ({ stream: initial.doStreamCalls.length === 1 ? textStream("working") : errorStream(new Error("upstream disconnected")) }),
        });
        const failingTool: MockLanguageModelV3 = new MockLanguageModelV3({
          doStream: async () => ({ stream: failingTool.doStreamCalls.length === 1
            ? toolCallStream("failing_tool", {})
            : toolCallStream("send_message", { kind: "message", text: "[SILENT]" }, "stop") }),
        });
        const toolDeps = depsFor(dir, failingTool);
        toolDeps.tools["failing_tool"] = tool({
          inputSchema: jsonSchema({ type: "object" }),
          execute: async (): Promise<string> => { throw new Error("tool store unavailable"); },
        });
        for (const { deps, reason } of [
          { deps: depsFor(dir, initial), reason: "upstream disconnected" },
          { deps: toolDeps, reason: 'Tool "failing_tool" failed: tool store unavailable' },
        ]) {
          const states: TurnStatus[] = [];
          const channel = Object.assign(new TestChannel(), { turnStatus: (state: TurnStatus) => states.push(state) });
          const gateway = new Gateway({ channels: [channel], handle: createHandleTurn(deps) });
          await assert.rejects(gateway.incoming({ id: "failure", user: "me", channel: "console", text: "hola" }),
            (err: Error) => err.message.includes(reason));
          assert.equal(states[0]?.state, "started");
          assert.ok(states.every((state) => state.turnId === states[0]?.turnId));
          const terminal = states.at(-1);
          assert.ok(terminal?.state === "failed" && terminal.reason.includes(reason));
          assert.equal(states.filter((state) => state.state === "failed" || state.state === "done").length, 1);
          assert.ok(channel.sent[0]?.text.includes(reason));
        }
      })));

  it("hands a failed turn to the backup with its own model identity, reasoning and context window", () =>
    withEnv({ KOU_RETRY_BACKOFF_MS: "0" }, () =>
      withDir("kou-backup-", async (dir) => {
        await appendMessages(dir, "kou", Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant", content: `Old turn ${i} ${"history ".repeat(50)}`,
        })));
        const primary = new MockLanguageModelV3({ doStream: async () => ({
          stream: errorStream(Object.assign(new Error("unsupported request"), { statusCode: 400 })),
        }) });
        const backup = new MockLanguageModelV3({ doStream: async () => ({
          stream: toolCallStream("send_message", { kind: "message", text: "ready" }, "stop"),
        }) });
        const deps = depsFor(dir, primary);
        const handle = createHandleTurn({
          ...deps,
          resolveModel: () => ({
            profile: "default", profileName: "Default", model: "test/model", fallback: "backup/model",
            reasoning: "high", fallbackReasoning: "low",
            contextWindowOverride: 100_000, fallbackContextWindowOverride: 1_000,
          }),
          createProviderFor: (m) => m === "backup/model" ? depsFor(dir, backup).createProviderFor() : deps.createProviderFor(),
        });
        const delivered: string[] = [];
        const phases: Array<[string, string | undefined]> = [];
        await handle("original request", {
          user: "me", signal: new AbortController().signal, deliver: collector(delivered),
          onPhase: (phase, detail) => { phases.push([phase, detail]); },
        });
        assert.ok(phases.some(([phase, detail]) => phase === "retrying" && detail === "fallback"), "the backup retry names the backup model");
        const primaryCall = primary.doStreamCalls[0] as unknown as { reasoning?: string; prompt: unknown };
        const backupCall = backup.doStreamCalls[0] as unknown as { reasoning?: string; prompt: unknown };
        assert.equal(primary.doStreamCalls.length, 1);
        assert.equal(primaryCall.reasoning, "high");
        assert.equal(backupCall.reasoning, "low", "the backup uses its own reasoning level");
        assert.match(JSON.stringify(primaryCall.prompt), /Old turn 0/, "the primary keeps its full window");
        assert.doesNotMatch(JSON.stringify(backupCall.prompt), /Old turn 0/, "the backup trims history to its own window");
        assert.match(JSON.stringify(backupCall.prompt), /Old turn 9/);
        assert.match(JSON.stringify(backupCall.prompt), /Model: backup\/model.*original request/);
        assert.deepEqual(delivered, ["ready"]);
      })));

  it("runs a turn with the profile's model, fallback and capabilities, and fails early without one", () =>
    withEnv({ FALLBACK_MODEL: "", KOU_RETRY_BACKOFF_MS: "0" }, () =>
      withDir("kou-flow-profile-", async (dir) => {
        const primary = new MockLanguageModelV3({ doStream: async () => ({
          stream: errorStream(Object.assign(new Error("unsupported request"), { statusCode: 400 })),
        }) });
        const backup = new MockLanguageModelV3({ doStream: async () => ({
          stream: toolCallStream("send_message", { kind: "message", text: "ready" }, "stop"),
        }) });
        const deps = depsFor(dir, primary);
        const seen: Array<{ sessionId?: string; profile?: string }> = [];
        const handle = createHandleTurn({
          ...deps,
          createProviderFor: (m) => depsFor(dir, m === "backup/model" ? backup : primary).createProviderFor(),
          resolveModel: (ctx) => {
            seen.push(ctx);
            return {
              profile: "smart", profileName: "smart", model: "profile/model", fallback: "backup/model",
              reasoning: "provider-default", fallbackReasoning: "provider-default",
              contextWindowOverride: null, fallbackContextWindowOverride: null,
              capabilities: { vision: true, audio: false, video: false },
            };
          },
        });
        const delivered: string[] = [];
        await handle("original request", { user: "me", signal: new AbortController().signal, deliver: collector(delivered), profile: "smart" });
        assert.deepEqual(seen, [{ sessionId: "kou", profile: "smart" }]);
        assert.equal(primary.doStreamCalls.length, 1);
        assert.equal(backup.doStreamCalls.length, 1);
        assert.match(JSON.stringify(backup.doStreamCalls[0]?.prompt), /Model: backup\/model/);
        assert.deepEqual(delivered, ["ready"]);

        const none = new MockLanguageModelV3({ doStream: async () => ({ stream: textStream("never") }) });
        const failing = createHandleTurn({
          ...depsFor(dir, none),
          resolveModel: () => ({
            profile: "smart", profileName: "smart", model: "", fallback: "",
            reasoning: "provider-default", fallbackReasoning: "provider-default",
            contextWindowOverride: null, fallbackContextWindowOverride: null,
            modelError: "profile has no model",
          }),
        });
        await assert.rejects(
          failing("hola", { user: "me", signal: new AbortController().signal, deliver: collector([]), profile: "smart" }),
          /profile has no model/,
        );
        assert.equal(none.doStreamCalls.length, 0);
      })));
});
