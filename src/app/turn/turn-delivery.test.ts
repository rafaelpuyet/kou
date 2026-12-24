// Delivery flows: bubbles, voice, silence, questions and cut retries.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { until, withEnv } from "../../testing/toolkit.js";
import { CHAT_SESSION_ID } from "../config.js";
import { CALL_NOTE_NAME, CALL_STARTED } from "../../gateway/call/call-mode.js";
import { VoiceChannel } from "../../gateway/call/channel-state.js";
import { readConversation } from "../../session/conversation.js";
import { Gateway } from "../../gateway/index.js";
import { TestChannel } from "../../testing/channel.js";
import type { TurnStatus } from "../../gateway/channel.js";
import { PushChannel } from "../../gateway/push/channel.js";
import { isSilentText } from "../../tools/send-message.js";
import { buildStructuredSummary } from "../../session/summary.js";
import { appendMessages, loadTranscript, Session } from "../../session/index.js";
import { ModelCallTimeoutError } from "../../llm/loop.js";
import { createHandleTurn } from "./turn.js";
import { collector, depsFor, errorStream, gen, run, textStream, toolCallStream, toolCallsStream } from "./turn-test-helpers.js";

describe("turn flow", () => {
  it("delivers bubbles in order, rejects later work, and keeps invalid or silent deliveries off the channel", () =>
    withEnv({ KOU_MAX_ITERATIONS: "4" }, () =>
      withDir("kou-flow-bubbles-", async (dir) => {
        const file = join(dir, "report file.txt");
        await writeFile(file, "report");
        const push = new PushChannel({ dataDir: dir, port: 0, host: "127.0.0.1", printPairing: false });
        const seen: Array<string | undefined> = [];
        const model: MockLanguageModelV3 = new MockLanguageModelV3({
          doStream: async () => ({ stream: [
            () => toolCallsStream([
              ["send_message", { kind: "message", bubbles: [{ text: "first", media: [file] }, { text: "second" }] }],
              ["write", {}], ["delegate_task", { action: "list" }],
            ]),
            () => toolCallStream("send_message", { kind: "message", bubbles: [{ text: "would leak" }, { media: [join(dir, "missing.txt")] }] }),
            () => toolCallStream("send_message", { kind: "message", text: "recovered" }),
            () => toolCallStream("send_message", { kind: "message", bubbles: [{ text: "[SILENT]" }] }),
          ][model.doStreamCalls.length - 1]!() }),
        });
        const deps = depsFor(dir, model);
        for (const name of ["write", "delegate_task"]) {
          deps.tools[name] = tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => { seen.push(name); return "ok"; } });
        }
        const batches: string[] = [];
        const handle = createHandleTurn(deps);
        const gateway = new Gateway({
          channels: [push], metricsDir: dir,
          handle: async (text, ctx) => {
            const result = await handle(text, ctx);
            batches.push(result.messages?.map((msg) => msg.content).join("\n") ?? "");
            return result;
          },
        });
        try {
          for (const text of ["deliver", "invalid", "silent"]) await gateway.incoming({ id: text, user: "111", channel: push.name, text });
          assert.deepEqual(seen, ["delegate_task"]);
          assert.match(batches[0]!, /The turn is already closed/);
          assert.match(batches[1]!, /"index":1.*missing or unreadable/);
          assert.doesNotMatch(batches[2]!, /SILENT|send_message/);
          const ends = push.events.since(0).filter((e) => e.kind === "turn-status" && ["done", "failed"].includes(e.state));
          assert.deepEqual(ends.map((e) => e.kind === "turn-status" && e.state), ["done", "done", "done"]);
          const messages = push.events.since(0).filter((event) => event.kind === "message");
          assert.deepEqual(messages.map(({ text, attachment }) => [text, attachment?.name]), [
            ["first", "report file.txt"], ["second", undefined], ["recovered", undefined],
          ]);
        } finally {
          gateway.close();
          await gateway.drain();
        }
        const metrics = (await readFile(join(dir, "metrics.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
        assert.deepEqual(metrics.map(({ bubbles, delivered, reason }) => [bubbles, delivered, reason]), [
          [2, true, "delivered"], [1, true, "delivered"], [0, false, "silent"],
        ]);
      })));

  it("sends every valid same-step message once, nothing when one is invalid, and only what is missing after a channel failure", () =>
    withDir("kou-flow-batch-", async (dir) => {
      const send = (text: string) => ["send_message", { kind: "message", text }] as [string, Record<string, unknown>];
      const runBatch = async (calls: Array<[string, Record<string, unknown> | string]>, rejects = "") => {
        const delivered: string[] = [];
        const model: MockLanguageModelV3 = new MockLanguageModelV3({
          doStream: async () => ({ stream: model.doStreamCalls.length === 1 ? toolCallsStream(calls) : toolCallsStream([send("again")]) }),
        });
        const result = await createHandleTurn(depsFor(dir, model))("batch", {
          user: "me", signal: new AbortController().signal,
          deliverBubbles: async (bubbles) => {
            if (bubbles[0]!.text === rejects) return "failed";
            delivered.push(...bubbles.map((bubble) => bubble.text));
            return "delivered";
          },
        });
        return { delivered, calls: model.doStreamCalls.length, log: result.messages?.map((msg) => msg.content).join("\n") ?? "" };
      };
      const valid = await runBatch([send("one"), send("two")]);
      assert.deepEqual([valid.delivered, valid.calls], [["one", "two"], 1]);

      const missing = { kind: "message", bubbles: [{ text: "bad" }, { media: [join(dir, "missing.txt")] }] };
      for (const [bad, reason] of [
        [["send_message", missing], /"index":1.*missing or unreadable/],
        [["send_message", '{"kind":"message","text":"cut'], /not valid JSON/],
        [send("[SILENT]"), /never mixed with \[SILENT\]/],
      ] as Array<[[string, Record<string, unknown> | string], RegExp]>) {
        const mixed = await runBatch([send("would leak"), bad]);
        assert.deepEqual([mixed.delivered, mixed.calls], [["again"], 2]);
        assert.match(mixed.log, reason);
        assert.match(mixed.log, /nothing was delivered/);
      }

      const cut = await runBatch([send("one"), send("two"), send("three")], "two");
      assert.deepEqual([cut.delivered, cut.calls], [["one", "again"], 2]);
      assert.match(cut.log, /Send only the ones that were not delivered/);
    }));

  it("retries delivery after a channel failure because the failed attempt is reset", () =>
    withDir("kou-flow-delivery-retry-", async (dir) => {
      const attempts: string[][] = [];
      const changes: Array<[boolean, boolean, boolean]> = [];
      const model = new MockLanguageModelV3({
        doStream: async () => ({ stream: toolCallStream("send_message", { kind: "message", text: "retry me" }) }),
      });
      const result = await createHandleTurn(depsFor(dir, model))("hola", {
        user: "me", signal: new AbortController().signal,
        deliverBubbles: async (bubbles) => {
          attempts.push(bubbles.map((bubble) => bubble.text));
          return attempts.length === 1 ? "failed" : "delivered";
        },
        checkpoint: {
          modelCall: () => undefined, toolStart: () => undefined, toolEnd: () => undefined,
          delivery: (flags) => { changes.push([flags.attempted === true, flags.used, flags.silent]); },
          disarm: () => undefined, arm: () => undefined,
        },
      });
      assert.deepEqual(attempts, [["retry me"], ["retry me"]]);
      assert.deepEqual(changes, [
        [true, false, false], [false, false, false], [true, false, false], [true, true, false],
      ]);
      assert.equal(model.doStreamCalls.length, 2);
      assert.equal(result.end, undefined);
    }));

  it("speech interrupts a voice turn, idle hangup resumes silently, and the call tells the agent when it starts and how it ends", () =>
    withDir("kou-voice-turn-", async (dir) => {
      const file = join(dir, "photo.png");
      await writeFile(file, "photo");
      const voice = new VoiceChannel();
      const heard: string[] = [];
      const prompts: string[] = [];
      const toolLists: string[] = [];
      const model = new MockLanguageModelV3({
        doStream: async ({ prompt, tools, abortSignal }) => {
          prompts.push(JSON.stringify(prompt));
          toolLists.push(JSON.stringify(tools));
          if (prompts.length === 1) await new Promise<void>((resolve) => abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
          if (prompts.length === 2 || prompts.length === 4) return { stream: toolCallStream("clarify", { questions: [{ question: `Question ${prompts.length}?` }] }) };
          return { stream: toolCallStream("send_message", { kind: "message", bubbles: [prompts.length === 3 ? { text: "Confirmed.", media: [file] } : { text: "[SILENT]" }] }) };
        },
      });
      const push = new PushChannel({ dataDir: dir, printPairing: false });
      const gateway = new Gateway({ channels: [push], session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
        handle: createHandleTurn(depsFor(dir, model)) });
      await appendMessages(dir, CHAT_SESSION_ID, [{ role: "user", content: "Previous request." }]);
      const speech = new AbortController();
      const run = { signal: speech.signal, onTextDelta: () => {}, onMessage: (t: string) => heard.push(t) };
      const first = voice.receive("First question", run);
      const request = gateway.incoming({ id: "voice", user: "owner", channel: "push", preface: { name: CALL_NOTE_NAME, content: CALL_STARTED }, text: "First question", name: "voice", voice });
      try {
        await until(() => prompts.length === 1);
        speech.abort();
        await first;
        await voice.receive("Correction", { ...run, signal: new AbortController().signal });
        voice.close("lost");
        await request;
        assert.deepEqual(heard, ["Confirmed."]);
        assert.deepEqual(push.events.since(0).flatMap((e) => e.kind === "message" ? [e.attachment?.name] : []), ["photo.png"], "a file sent by voice reaches the chat");
        assert.equal(prompts.length, 5);
        assert.match(prompts[2]!, /"ok":false,"error":"clarify is not available because call mode is on/);
        assert.deepEqual(push.events.since(0).flatMap((e) => e.kind === "question" ? [e.question] : []), ["Question 4?"], "clarify works again once the call ends");
        assert.match(toolLists[0]!, /"clarify"/);
        assert.equal(new Set(toolLists).size, 1, "a call keeps the tool list");
        assert.match(prompts[3]!, /Previous request[\s\S]*You are now in a live voice call[\s\S]*First question[\s\S]*Correction[\s\S]*Confirmed[\s\S]*The call has ended\. The connection was lost/);
        const systems = prompts.map((prompt) => JSON.stringify(JSON.parse(prompt)[0]));
        assert.equal(new Set(systems).size, 1, "a call keeps the cached prefix");
        assert.deepEqual(readConversation(dir, CHAT_SESSION_ID, 20).flatMap((row) => row.kind === "progress" ? [] : [row.text]), ["Previous request."]);
        const rows = (await loadTranscript(dir, CHAT_SESSION_ID)).filter((row) => row.role === "user").slice(1);
        assert.deepEqual(rows.map((row) => row.name), ["call", "voice", "voice", "call"], "Kou's notes are not stored as the person's words");
        assert.match(buildStructuredSummary(rows), /# Goal\nFirst question/);
      } finally { voice.close(); gateway.close(); }
    }));

  it("delivers nothing for any silence spelling and reminds a turn that never uses send_message", () =>
    withDir("kou-flow-silent-", async (dir) => {
      for (const variant of ["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY", "[SILENT]\nruido"]) {
        let n = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => ({ stream: n++ === 0 ? toolCallStream("send_message", { kind: "message", text: variant }) : textStream("privado") }), doGenerate: async () => gen(),
        });
        const delivered: string[] = [];
        await run(dir, model, { deliver: collector(delivered) });
        assert.deepEqual(delivered, [], variant);
      }
      assert.equal(isSilentText("the [SILENT] token in the middle of a sentence is content"), false);
      await withEnv({ KOU_MAX_CONTINUATIONS: "2" }, async () => {
        let c = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => ({ stream: textStream(`pensando ${(c += 1)}`) }), doGenerate: async () => gen(),
        });
        await run(dir, model);
        assert.equal(model.doStreamCalls.length, 3, "the main call plus two reminders");
        const reminder = model.doStreamCalls[1]?.prompt.at(-1);
        assert.ok(reminder?.role === "user");
        const text = reminder.content.find((part) => part.type === "text")?.text ?? "";
        assert.match(text, /close the turn with one `send_message` call/);
        assert.match(text, /one bubble with `\[SILENT\]`/);
      });
    }));

  it("sends a question with its options plus the free-text alternative and keeps waiting on an invalid answer", () =>
    withEnv({ KOU_MAX_ITERATIONS: "6" }, () =>
      withDir("kou-flow-ask-", async (dir) => {
        let n = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => ({ stream: n++ === 0 ? textStream("privado") : n === 2 ? toolCallStream("clarify", { questions: [{ question: "¿Borro o archivo?", options: ["delete", "archive"] }] }) : n === 3 ? textStream("listo") : toolCallStream("send_message", { kind: "message", text: "[SILENT]" }) }), doGenerate: async () => gen(),
        });
        const states: TurnStatus[] = [];
          const channel = Object.assign(new TestChannel(), { turnStatus: (status: TurnStatus) => { states.push(status); } });
        const gateway = new Gateway({ channels: [channel], handle: createHandleTurn(depsFor(dir, model)) });
        const incoming = (text: string) => gateway.incoming({ id: text, user: "me", channel: "console", text });
        const pending = incoming("hola");
        try {
          await until(() => channel.sent.length > 0);
          assert.match(channel.sent[0]?.text ?? "", /1\. delete/);
          assert.match(channel.sent[0]?.text ?? "", /I will write my answer/);
          assert.equal(states.at(-1)?.phase, "approval");
          await incoming("9");
          assert.equal(states.at(-1)?.phase, "approval");
          await incoming("2");
          await pending;
          assert.equal(states.at(-1)?.state, "done");
        } finally {
          gateway.abortInProgress();
          await gateway.drain();
        }
      })));

  it("never reopens a delivered turn and tells a cut apart from a provider failure", () =>
    withEnv({ KOU_RETRY_BACKOFF_MS: "0", KOU_MAX_ITERATIONS: "20" }, () =>
      withDir("kou-flow-cut-", async (dir) => {
        let n = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => {
            n += 1;
            if (n === 2) return { stream: errorStream(new Error("Failed to process successful response")) };
            return { stream: n === 4 ? toolCallStream("send_message", { kind: "message", text: "[SILENT]" }, "stop") : toolCallStream("send_message", { kind: "message", text: "¿Qué preferís?" }, "stop") };
          },
          doGenerate: async () => gen(),
        });
        const delivered: string[] = [];
        await run(dir, model, { deliver: collector(delivered) });
        assert.deepEqual(delivered, ["¿Qué preferís?"], "the retry never repeats a delivered message");
        assert.equal(n, 1, "there is no second request after delivery");

        const cut = new MockLanguageModelV3({ doStream: async () => ({ stream: errorStream(new ModelCallTimeoutError("chunk", 250)) }), doGenerate: async () => gen() });
        const channel = new TestChannel();
        const gateway = new Gateway({ channels: [channel], handle: createHandleTurn(depsFor(dir, cut)) });
        await assert.rejects(gateway.incoming({ id: "cut", user: "me", channel: "console", text: "hola" }), /llm error|timeout/);
        assert.equal(channel.sent.length, 1, "a cut gets one harness notice");
        assert.match(channel.sent[0]?.text ?? "", /250 ms \(chunk limit\)/);

        const broken = new MockLanguageModelV3({ doStream: async () => ({ stream: errorStream(new Error("500 upstream")) }), doGenerate: async () => gen() });
        const failed: string[] = [];
        await assert.rejects(run(dir, broken, { deliver: collector(failed) }), /llm error/);
        assert.deepEqual(failed, [], "a provider failure is not a cut");
      })));
});
