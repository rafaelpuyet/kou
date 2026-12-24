import assert from "node:assert/strict";
import { it } from "node:test";
import { TestChannel } from "../../testing/channel.js";
import { until, withDir } from "../../testing/toolkit.js";
import type { Incoming } from "../channel.js";
import { Gateway } from "../gateway.js";
import { PushChannel } from "../push/channel.js";
import { VoiceChannel } from "./channel-state.js";
import { closeSocket, connect, voiceNote, waitFor } from "./live-test-helpers.js";

it("keeps the chat waiting while its session is in a call, and runs it in order afterwards", () =>
  withDir("kou-call-chat-", async (dir) => {
    const channel = new PushChannel({
      port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, transcribe: async () => "hello",
      resolveSession: (id) => id ?? "main",
    });
    const spoken: string[] = [];
    channel.configureCall({ turn: async (text) => { spoken.push(text); return ""; }, speak: async () => voiceNote });
    const ran: Incoming[] = [];
    channel.receive(async (message) => { ran.push(message); });
    await until(() => channel.port !== 0);
    const { token } = channel.store.redeem(channel.store.newPairCode(), "phone")!;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const send = async (text: string, sessionId: string) =>
      (await fetch(`http://127.0.0.1:${channel.port}/message`, { method: "POST", headers, body: JSON.stringify({ text, sessionId }) })).status;
    const openCall = async () =>
      ((await (await fetch(`http://127.0.0.1:${channel.port}/history?sessionId=main`, { headers })).json()) as { call: string | null }).call;
    const ws = await connect(channel.port, token, "/call/live?sessionId=main");
    try {
      const { callId } = await waitFor(ws, (event) => event.type === "ready");
      assert.equal(await openCall(), callId, "a device that opens the app sees the call");
      assert.ok(channel.events.since(0).some((event) => event.kind === "call-live" && event.callId === callId && event.sessionId === "main"));
      assert.deepEqual([await send("one", "main"), await send("two", "main"), await send("elsewhere", "other")], [202, 202, 202]);
      await until(() => ran.length === 1);
      assert.equal(ran[0]?.text, "elsewhere", "other sessions go on");

      const question = channel.events.push({ kind: "question", sessionId: "main", question: "Which day?", options: ["Monday"] });
      const answer = await fetch(`http://127.0.0.1:${channel.port}/answer`, { method: "POST", headers, body: JSON.stringify({ id: question.id, answer: "Monday" }) });
      assert.equal(answer.status, 200);
      await until(() => spoken.length === 1);
      assert.match(spoken[0]!, /Which day\?\nMonday/, "an answer is part of the call");

      await closeSocket(ws);
      await until(() => ran.length === 3, 4000);
      assert.deepEqual(ran.slice(1).map((message) => [message.text, message.afterCall]), [["one", true], ["two", true]]);
      assert.equal(await openCall(), null);
      assert.equal(channel.events.pending().length, 0);
    } finally {
      ws.terminate();
      await channel.stop();
    }
  }));

it("does not let a chat message cut the turn of a call", async () => {
  const voice = new VoiceChannel();
  const order: string[] = [];
  let hangUp = (): void => undefined;
  const gateway = new Gateway({
    channels: [new TestChannel()],
    handle: async (text, ctx) => {
      if (text === "from the call") {
        ctx.watchCall?.(() => voice.connected);
        await new Promise<void>((resolve) => { hangUp = resolve; });
        ctx.signal.throwIfAborted();
      }
      order.push(text);
      return text;
    },
  });
  void voice.receive("from the call", { signal: new AbortController().signal, onTextDelta: () => undefined });
  const message = (text: string): Incoming => ({ id: text, user: "me", channel: "console", text });
  const call = gateway.incoming({ ...message("from the call"), name: "voice", voice });
  await until(() => gateway.isBusy());
  await new Promise((done) => setTimeout(done, 20));
  const chat = [gateway.incoming(message("one")), gateway.incoming(message("two"))];
  hangUp();
  await Promise.all([call, ...chat]);
  assert.deepEqual(order, ["from the call", "one", "two"]);
});
