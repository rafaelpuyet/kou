// A chat turn cut by the death of the process resumes on the next boot from its last
// request and unanswered tool calls; a deliberate cut (a new message, a provider failure)
// does not come back, and a cut call goes on in the chat.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonSchema, tool, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { allowTools, until } from "../../testing/toolkit.js";
import { VoiceChannel } from "../../gateway/call/channel-state.js";
import { Gateway } from "../../gateway/index.js";
import type { Channel, Outgoing, TurnStatus } from "../../gateway/channel.js";
import { appendMessages, loadTranscript, withDb } from "../../session/store.js";
import { createTurnCheckpointStore } from "../../session/turn-checkpoints.js";
import { createHandleTurn } from "./turn.js";

import { depsFor, textStream, toolCallStream } from "./turn-test-helpers.js";

interface TestChannel extends Channel {
  sent: Outgoing[];
  statuses: TurnStatus[];
}

function testChannel(name = "test"): TestChannel {
  const sent: Outgoing[] = [];
  const statuses: TurnStatus[] = [];
  return {
    name, sent, statuses,
    send: async (out) => { sent.push(out); return "delivered"; },
    receive: () => undefined,
    turnStatus: (event) => { statuses.push(event); },
  };
}

function handleFor(dir: string, model: MockLanguageModelV3, extraTools: ToolSet = {}) {
  const deps = depsFor(dir, model);
  return createHandleTurn({
    ...deps, systemChannel: "test",
    tools: { send_message: deps.tools["send_message"]!, ...extraTools },
  });
}

function gatewayFor(
  dir: string, channel: TestChannel, handle: ReturnType<typeof handleFor>,
  turnStore = createTurnCheckpointStore(dir),
): Gateway {
  return new Gateway({
    channels: [channel], handle, turnStore,
    session: { recordTurn: (messages, sessionId) => appendMessages(dir, sessionId, messages) },
  });
}

function hangingTool(started: () => void): ToolSet {
  return {
    slow: tool({
      description: "never finishes",
      inputSchema: jsonSchema({ type: "object" }),
      execute: async (_input: unknown, options: unknown) => {
        started();
        return new Promise<string>((_, reject) => {
          const signal = (options as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
          if (signal?.aborted === true) reject(signal.reason ?? new Error("aborted"));
          else signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        });
      },
    }),
  };
}

describe("chat turn resume", () => {
  it("continues from the checkpoint after the process dies and closes the uncertain tool", () =>
    withDir("kou-turn-resume-", async (dir) => {
      const firstStarted = { done: false };
      const model1 = new MockLanguageModelV3({
        doStream: async () => ({ stream: toolCallStream("slow", { x: 1 }) }),
      });
      const channel1 = testChannel();
      const gateway1 = gatewayFor(dir, channel1, handleFor(dir, model1, hangingTool(() => {
        firstStarted.done = true;
      })));
      const firstTurn = gateway1.incoming({ id: "m1", channel: "test", user: "me", text: "hola", sessionId: "kou" });
      firstTurn.catch(() => undefined);
      await until(() => firstStarted.done);

      let resumedPrompt = "";
      let resumedCalls = 0;
      const model2 = new MockLanguageModelV3({
        doStream: async ({ prompt }) => {
          resumedCalls += 1;
          resumedPrompt = JSON.stringify(prompt);
          return { stream: resumedCalls === 1
            ? toolCallStream("send_message", { kind: "message", text: "listo" })
            : textStream("done") };
        },
      });
      const channel2 = testChannel();
      const gateway2 = gatewayFor(dir, channel2, handleFor(dir, model2));
      gateway2.resumeActiveTurns();
      await until(() => channel2.sent.some((out) => out.text === "listo"));

      try {
        assert.match(resumedPrompt, /"toolName":"slow"/, "the unanswered call is in the resumed context");
        assert.match(resumedPrompt, /The process stopped before this tool's outcome was recorded/);
        assert.match(resumedPrompt, /The run was interrupted\. Check the uncertain tool's effects/);
        const transcript = await loadTranscript(dir, "kou");
        assert.equal(transcript.filter((m) => m.role === "user" && m.content === "hola").length, 1, "the user message is not stored twice");
        assert.ok(transcript.some((m) => m.content.includes("The run was interrupted")), "the uncertain note reaches the transcript");
        await until(() => channel2.statuses.some((s) => s.state === "done"));
        assert.equal(createTurnCheckpointStore(dir).list("chat").length, 0, "the finished turn clears its checkpoint");
      } finally {
        gateway1.abortInProgress();
        await firstTurn.catch(() => undefined);
      }
    }));

  it("does not resume after a new message or a provider failure", () =>
    withDir("kou-turn-stop-", async (dir) => {
      const store = createTurnCheckpointStore(dir);
      const started2: string[] = [];
      let calls2 = 0;
      const m2 = new MockLanguageModelV3({
        doStream: async () => {
          calls2 += 1;
          return { stream: calls2 === 1
            ? toolCallStream("slow", {})
            : toolCallStream("send_message", { kind: "message", text: "segundo" }) };
        },
      });
      const g2 = gatewayFor(dir, testChannel(), handleFor(dir, m2, hangingTool(() => started2.push("first"))), store);
      const oldTurn = g2.incoming({ id: "a", channel: "test", user: "me", text: "viejo", sessionId: "kou" });
      oldTurn.catch(() => undefined);
      await until(() => started2.includes("first"));
      await g2.incoming({ id: "b", channel: "test", user: "me", text: "nuevo", sessionId: "kou" });
      await assert.rejects(oldTurn, /new message/);
      assert.equal(store.list("chat").length, 0, "the replaced turn leaves no checkpoint");

      const failing = (async () => { throw new Error("llm error: provider down"); }) as unknown as ReturnType<typeof handleFor>;
      const g3 = gatewayFor(dir, testChannel(), failing, store);
      await assert.rejects(g3.incoming({ id: "c", channel: "test", user: "me", text: "falla", sessionId: "kou" }), /provider down/);
      assert.equal(store.list("chat").length, 0, "a provider failure clears the checkpoint");

      const m4 = new MockLanguageModelV3({ doStream: async () => ({ stream: textStream("no") }) });
      const g4 = gatewayFor(dir, testChannel(), handleFor(dir, m4), store);
      g4.resumeActiveTurns();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(m4.doStreamCalls.length, 0, "nothing is resumed after a clean cut");
    }));

  it("keeps image bytes out of the checkpoint JSON and rehydrates them for the resumed request", () =>
    withDir("kou-turn-media-resume-", async (dir) => {
      const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await writeFile(join(dir, "pic.png"), PNG);
      let calls1 = 0;
      const hold = { started: false };
      const model1 = new MockLanguageModelV3({
        doStream: async () => {
          calls1 += 1;
          if (calls1 === 1) return { stream: toolCallStream("read", { path: "pic.png" }) };
          hold.started = true;
          return { stream: new ReadableStream({ start() {} }) };
        },
      });
      const gateway1 = gatewayFor(dir, testChannel(), handleFor(dir, model1, {
        read: allowTools(dir)["read"] as never,
      }));
      const firstTurn = gateway1.incoming({ id: "m1", channel: "test", user: "me", text: "mira la foto", sessionId: "kou" });
      firstTurn.catch(() => undefined);
      let captured: unknown;
      try {
        await until(() => hold.started);
        const raw = withDb(dir, (db) =>
          (db.prepare("SELECT state FROM turn_checkpoints WHERE owner = 'chat'").get() as { state: string }).state);
        assert.doesNotMatch(raw, /"0":137/, "the image bytes are not serialized inline in the checkpoint");
        assert.equal(raw.length < 20_000, true, "the checkpoint state stays small");
        const blobs = withDb(dir, (db) =>
          (db.prepare("SELECT COUNT(*) AS n FROM turn_checkpoint_media").get() as { n: number }).n);
        assert.equal(blobs >= 1, true, "the checkpoint keeps a reference to the image bytes");

        let calls2 = 0;
        const model2 = new MockLanguageModelV3({
          doStream: async ({ prompt }) => {
            calls2 += 1;
            captured ??= prompt;
            return { stream: calls2 === 1
              ? toolCallStream("send_message", { kind: "message", text: "visto" })
              : textStream("done") };
          },
        });
        const channel2 = testChannel();
        const gateway2 = gatewayFor(dir, channel2, handleFor(dir, model2));
        gateway2.resumeActiveTurns();
        await until(() => channel2.sent.some((out) => out.text === "visto"));
        const files: Array<Record<string, unknown>> = [];
        const walk = (node: unknown): void => {
          if (Array.isArray(node)) { node.forEach(walk); return; }
          if (node === null || typeof node !== "object") return;
          const rec = node as Record<string, unknown>;
          if (rec["mediaType"] === "image/png") files.push(rec);
          Object.values(rec).forEach(walk);
        };
        walk(captured);
        const file = files.find((item) => item["type"] === "file" || item["data"] !== undefined);
        assert.ok(file !== undefined, "the resumed prompt carries the image");
        const rawData = file["data"] ?? file["image"];
        const data = rawData !== null && typeof rawData === "object" && "data" in (rawData as object)
          ? (rawData as { data: unknown }).data
          : rawData;
        const bytes = data instanceof Uint8Array
          ? Buffer.from(data)
          : typeof data === "string" ? Buffer.from(data, "base64") : Buffer.alloc(0);
        assert.deepEqual([...bytes], [...PNG], "the image bytes come back as valid model data");
        await until(() => channel2.statuses.some((s) => s.state === "done"));
        const remaining = withDb(dir, (db) =>
          (db.prepare("SELECT COUNT(*) AS n FROM turn_checkpoint_media").get() as { n: number }).n);
        assert.equal(remaining, 0, "the finished turn removes its checkpoint media");
      } finally {
        gateway1.abortInProgress();
        await firstTurn.catch(() => undefined);
      }
    }));

  it("still reads media bytes that an older version saved inside the checkpoint", () =>
    withDir("kou-turn-old-media-", async (dir) => {
      const store = createTurnCheckpointStore(dir);
      const messages = [{ role: "user" as const, content: [{ type: "file" as const, data: new Uint8Array([137, 80, 78]), mediaType: "image/png" }] }];
      const saved = {
        version: 1 as const, turnId: "t", owner: "chat" as const, sessionId: "kou", channel: "test", user: "me",
        id: "m", text: "look", userMessageStored: true, calls: [], messages,
      };
      store.save(saved);
      withDb(dir, (db) => db.prepare("UPDATE turn_checkpoints SET state = ?").run(JSON.stringify(saved)));
      assert.deepEqual(store.list("chat")[0]?.messages, messages);
    }));

  it("goes on in the chat when a crash cuts a call", () =>
    withDir("kou-turn-voice-", async (dir) => {
      const store = createTurnCheckpointStore(dir);
      const started: string[] = [];
      const voice = new VoiceChannel();
      void voice.receive("hola", { signal: new AbortController().signal, onTextDelta: () => undefined });
      const model = new MockLanguageModelV3({ doStream: async () => ({ stream: toolCallStream("slow", {}) }) });
      const g = gatewayFor(dir, testChannel(), handleFor(dir, model, hangingTool(() => started.push("voice"))), store);
      const turn = g.incoming({ id: "v", channel: "test", user: "owner", text: "hola", sessionId: "kou", name: "voice", voice });
      turn.catch(() => undefined);
      await until(() => started.includes("voice"));
      const prompts: string[] = [];
      const next = new MockLanguageModelV3({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return { stream: toolCallStream("send_message", { kind: "message", text: "written" }) };
        },
      });
      const channel = testChannel();
      gatewayFor(dir, channel, handleFor(dir, next), store).resumeActiveTurns();
      await until(() => channel.sent.some((out) => out.text === "written"));
      assert.match(prompts[0]!, /"toolName":"slow"[\s\S]*The call has ended\. Kou stopped and started again/);
      assert.equal((await loadTranscript(dir, "kou")).filter((row) => row.name === "call").length, 1);
      g.abortInProgress();
      await assert.rejects(turn, /server shutdown/);
    }));

  it("keeps the checkpoint of an orderly shutdown and resumes with the same turn id", () =>
    withDir("kou-turn-shutdown-", async (dir) => {
      const store = createTurnCheckpointStore(dir);
      const started: string[] = [];
      const model1 = new MockLanguageModelV3({ doStream: async () => ({ stream: toolCallStream("slow", {}) }) });
      const channel1 = testChannel();
      const g1 = gatewayFor(dir, channel1, handleFor(dir, model1, hangingTool(() => started.push("shutdown"))), store);
      const turn = g1.incoming({ id: "s", channel: "test", user: "me", text: "sigue", sessionId: "kou" });
      turn.catch(() => undefined);
      await until(() => started.includes("shutdown"));
      const turnId = store.list("chat")[0]?.turnId;
      assert.ok(turnId !== undefined);
      g1.close();
      g1.abortInProgress();
      await assert.rejects(turn, /server shutdown/);
      const kept = store.list("chat");
      assert.equal(kept.length, 1, "shutdown keeps the checkpoint");
      assert.equal(kept[0]?.turnId, turnId);
      assert.equal(channel1.statuses.some((s) => s.state === "failed"), false, "a turn that will resume is not reported as failed");

      const model2 = new MockLanguageModelV3({
        doStream: async () => ({ stream: toolCallStream("send_message", { kind: "message", text: "seguí" }) }),
      });
      const channel2 = testChannel();
      const g2 = gatewayFor(dir, channel2, handleFor(dir, model2), store);
      g2.resumeActiveTurns();
      await until(() => channel2.sent.some((out) => out.text === "seguí"));
      const starts = channel2.statuses.filter((s) => s.state === "started").map((s) => s.turnId);
      assert.deepEqual(starts, [turnId], "the resumed turn keeps its id");
      await until(() => channel2.statuses.some((s) => s.state === "done"));
    }));
});
