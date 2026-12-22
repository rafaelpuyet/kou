// What the provider already received is never rewritten: each request extends the previous one.
import { it } from "node:test";
import assert from "node:assert/strict";
import { jsonSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { withDir } from "../../testing/tmp.js";
import { withEnv } from "../../testing/toolkit.js";
import { TestChannel } from "../../testing/channel.js";
import { Gateway } from "../../gateway/index.js";
import { readConversation } from "../../session/conversation.js";
import { Session } from "../../session/index.js";
import { createHandleTurn } from "./turn.js";
import { USAGE, depsFor, errorStream, parts, textStream, toolCallStream } from "./turn-test-helpers.js";

const thinkingCall = (id: string) => parts([
  { type: "stream-start", warnings: [] },
  { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: `thinking ${id}` }, { type: "reasoning-end", id: "r" },
  { type: "tool-call", toolCallId: id, toolName: "inspect", input: "{}" },
  { type: "finish", usage: USAGE, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
]);

it("extends the same request across turns, a cut attempt, an empty answer and a missed delivery", () =>
  withEnv({ KOU_RETRY_BACKOFF_MS: "0" }, () => withDir("kou-turn-cache-", async (dir) => {
    const send = (text: string) => toolCallStream("send_message", { kind: "message", text });
    const script = [
      () => thinkingCall("a1"), () => send("first"),
      () => thinkingCall("b1"), () => errorStream(new Error("stream disconnected")), () => thinkingCall("b2"), () => send("second"),
      () => thinkingCall("c1"), () => textStream(""), () => textStream("private draft"), () => thinkingCall("c2"), () => send("third"),
      () => send("fourth"),
    ];
    let step = 0;
    const model = new MockLanguageModelV3({ doStream: async () => ({ stream: script[step++]!() as never }) });
    const deps = depsFor(dir, model);
    deps.tools["inspect"] = tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => "evidence" });
    const channel = new TestChannel();
    const gateway = new Gateway({ channels: [channel], handle: createHandleTurn(deps), session: new Session({ dataDir: dir, agentId: "kou" }) });
    try {
      for (const [index, text] of ["one", "two", "three", "four"].entries()) {
        await gateway.incoming({ user: "owner", channel: channel.name, id: `m${index}`, text, messageId: 40 + index });
      }
    } finally {
      gateway.close();
    }
    const calls = model.doStreamCalls;
    assert.equal(calls.length, script.length);
    for (let i = 1; i < calls.length; i += 1) {
      const before = calls[i - 1]!;
      assert.deepEqual(calls[i]!.tools, before.tools, `request ${i + 1} declares the same tools`);
      assert.deepEqual(calls[i]!.prompt.slice(0, before.prompt.length), before.prompt, `request ${i + 1} extends the previous one`);
    }
    assert.match(JSON.stringify(calls.at(-1)!.prompt), /\[msg:40\] one.*\[msg:42\] three/, "earlier messages stay addressable");
    const shown = readConversation(dir, "kou", 50).filter((entry) => entry.kind === "user").map((entry) => entry.text);
    assert.deepEqual(shown, ["one", "two", "three", "four"], "tags and internal notes never reach the visible chat");
  })));
