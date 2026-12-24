import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WebSocket } from "ws";
import { until, withDir } from "../../testing/toolkit.js";
import { PushChannel } from "../push/channel.js";
import type { VoiceChannel } from "./channel-state.js";
import { closeSocket, connect, rejectionStatus, sendVoice, speech, voiceNote, waitFor } from "./live-test-helpers.js";

type Turn = { text: string; channel: VoiceChannel };

async function open(dir: string, returnMs: number, turn: (turn: Turn, say: (text: string) => void) => void) {
  const channel = new PushChannel({
    port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, callReturnMs: returnMs,
    transcribe: async () => "book the table",
  });
  channel.configureCall({
    turn: async (text, run) => {
      void run.channel?.receive(text, run);
      turn({ text, channel: run.channel! }, (line) => run.onMessage?.(line));
      return "";
    },
    speak: async () => voiceNote,
  });
  await channel.listen();
  const pair = () => channel.store.redeem(channel.store.newPairCode(), "phone")!.token;
  return { channel, pair, calls: () => channel.events.since(0).filter((event) => event.kind === "call") };
}

describe("a call that loses its connection", () => {
  it("goes on where it was when the device comes back, and only for that device", () =>
    withDir("kou-call-back-", async (dir) => {
      let say: (text: string) => void = () => undefined;
      const { channel, pair, calls } = await open(dir, 5000, (_turn, speak) => { say = speak; });
      const [phone, other] = [pair(), pair()];
      let ws: WebSocket = await connect(channel.port, phone, "/call/live?resumable=1");
      try {
        const { callId } = await waitFor(ws, (event) => event.type === "ready");
        await waitFor(ws, (event) => event.type === "listening");
        const heard = waitFor(ws, (event) => event.type === "transcript");
        sendVoice(ws);
        await heard;
        ws.terminate();
        await until(() => !channel.events.since(0).some((event) => event.kind === "call"));
        await new Promise((done) => setTimeout(done, 100));
        say("It is booked.");
        assert.equal(await rejectionStatus(await connect(channel.port, other)), 409, "another device still finds it busy");
        assert.equal(await rejectionStatus(await connect(channel.port, other, `/call/live?resume=${callId}`)), 410);

        ws = await connect(channel.port, phone, `/call/live?resumable=1&resume=${callId}`);
        const [ready, audio] = await Promise.all([
          waitFor(ws, (event) => event.type === "ready"),
          waitFor(ws, (event) => event.type === "audio"),
        ]);
        assert.equal(ready["callId"], callId);
        assert.deepEqual((ready["turns"] as Array<{ text: string }>).map((turn) => turn.text), ["book the table", "It is booked."]);
        assert.ok(audio, "what was said meanwhile is spoken now");
        assert.equal(calls().length, 0, "the call never ended");
        await closeSocket(ws);
        await until(() => calls().length === 1, 4000);
        assert.equal(calls()[0]?.kind === "call" && calls()[0]?.ending, "hangup");
      } finally {
        ws.terminate();
        await channel.stop();
      }
    }));

  it("gives the agent the cut sentence and saves the call when nobody comes back", () =>
    withDir("kou-call-gone-", async (dir) => {
      const turns: Turn[] = [];
      const { channel, pair, calls } = await open(dir, 300, (turn) => { turns.push(turn); });
      const phone = pair();
      const ws = await connect(channel.port, phone, "/call/live?resumable=1");
      let again: WebSocket | undefined;
      try {
        await waitFor(ws, (event) => event.type === "listening");
        const started = waitFor(ws, (event) => event.type === "speech-start");
        for (let offset = 0; offset < speech.length; offset += 1024) ws.send(Buffer.from(speech.subarray(offset, offset + 1024)));
        await started;
        ws.terminate();
        await until(() => turns.length === 1, 4000);
        assert.equal(turns[0]?.text, "book the table");
        const prompts: string[] = [];
        await turns[0]!.channel.drive("book the table", undefined, undefined, async (text) => { prompts.push(text); });
        assert.match(prompts.join(), /The connection was lost[\s\S]*last sentence may be incomplete/);
        await until(() => calls().length === 1, 4000);
        const [call] = calls();
        assert.ok(call?.kind === "call");
        assert.deepEqual([call.ending, call.audio, call.turns.map((turn) => turn.text)], ["interrupted", "ready", ["book the table"]]);

        // The app was killed: the same device calls again without waiting for the old call.
        const stale = await connect(channel.port, phone, "/call/live?resumable=1");
        await waitFor(stale, (event) => event.type === "ready");
        stale.terminate();
        again = await connect(channel.port, phone, "/call/live?resumable=1");
        await waitFor(again, (event) => event.type === "ready");
        await until(() => calls().length === 2, 4000);
      } finally {
        ws.terminate();
        again?.terminate();
        await channel.stop();
      }
    }));
});

it("ends the sentence as soon as the microphone is muted, and only if there was one", () =>
  withDir("kou-call-mute-", async (dir) => {
    const { channel, pair } = await open(dir, 300, () => undefined);
    const ws = await connect(channel.port, pair());
    const heard: string[] = [];
    try {
      await waitFor(ws, (event) => event.type === "listening");
      ws.on("message", (raw: Buffer) => heard.push((JSON.parse(raw.toString()) as { type: string }).type));
      const mute = JSON.stringify({ type: "mute" });
      ws.send(mute);
      const transcript = waitFor(ws, (event) => event.type === "transcript");
      const done = waitFor(ws, (event) => event.type === "done");
      for (let offset = 0; offset < speech.length; offset += 1000) ws.send(Buffer.from(speech.subarray(offset, offset + 1000)));
      ws.send(mute);
      assert.equal((await transcript)["text"], "book the table");
      ws.send(mute);
      await done;
      await new Promise((settle) => setTimeout(settle, 200));
      assert.deepEqual(heard.filter((type) => type.startsWith("speech") || type === "transcript"), ["speech-pending", "speech-start", "speech-end", "transcript"]);
    } finally {
      ws.terminate();
      await channel.stop();
    }
  }));
