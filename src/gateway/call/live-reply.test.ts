import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { until, withDir } from "../../testing/toolkit.js";
import { PushChannel } from "../push/channel.js";
import { closeSocket, connect, sendVoice, waitFor } from "./live-test-helpers.js";
import { wav } from "./live-audio.js";

/** A second and a half of sound that carries its own text, to know what the person hears. */
const say = (text: string): Uint8Array => wav(Buffer.concat([Buffer.alloc(48_000), Buffer.from(text.padEnd(20))]));
const textOf = (event: Record<string, unknown>): string =>
  Buffer.from(event["data"] as string, "base64").subarray(-20).toString().trim();

describe("the reply during a call", () => {
  it("survives a noise and a sentence without audio, and stops for real words", () =>
    withDir("kou-call-reply-", async (dir) => {
      const heard = ["tell me", "", "stop there"];
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, transcribe: async () => heard.shift() ?? "",
      });
      const turns: Array<{ text: string; signal: AbortSignal }> = [];
      channel.configureCall({
        turn: async (text, run) => {
          turns.push({ text, signal: run.signal });
          run.onMessage?.(turns.length === 1 ? "First. Second. Broken. 👍 Last." : "Fine.");
          return "";
        },
        speak: async (text) => {
          if (text.includes("Broken")) throw new Error("no voice");
          return say(text);
        },
      });
      await channel.listen();
      const { token } = channel.store.redeem(channel.store.newPairCode(), "test")!;
      const ws = await connect(channel.port, token);
      const audio: string[] = [];
      const events: string[] = [];
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        events.push(String(event["type"]));
        if (event["type"] === "audio") audio.push(textOf(event));
      });
      try {
        await waitFor(ws, (event) => event.type === "listening");
        const failed = waitFor(ws, (event) => event.type === "error");
        sendVoice(ws);
        assert.equal((await failed)["message"], "The reply could not be played. It is available as text.");
        await until(() => audio.length === 3);
        assert.deepEqual(audio, ["First.", "Second.", "Last."], "one sentence without audio does not end the reply");

        audio.length = 0;
        sendVoice(ws);
        await until(() => audio.length === 3, 4000);
        assert.deepEqual(audio, ["First.", "Second.", "Last."], "what the noise covered is said again");
        assert.equal(turns.length, 1);
        assert.ok(events.lastIndexOf("speech-discarded") > events.lastIndexOf("speech-start"));

        audio.length = 0;
        const done = waitFor(ws, (event) => event.type === "done");
        sendVoice(ws);
        await done;
        assert.deepEqual(turns.map((turn) => turn.text), ["tell me", "stop there"]);
        assert.deepEqual(audio, ["Fine."]);
      } finally {
        await closeSocket(ws);
        await channel.stop();
      }
    }));
});
