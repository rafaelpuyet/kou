import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { until, withDir } from "../../testing/toolkit.js";
import { auth, rig } from "../push-test-helpers.js";
import { PushChannel } from "../push/channel.js";
import { endCallRecord, recordCall, startCallRecord } from "./recording.js";

it("streams an authenticated byte range from a stored recording", () =>
  withDir("kou-call-audio-range-", async (dir) => {
    const id = "call-00000000-0000-4000-8000-000000000001";
    const calls = join(dir, "calls");
    mkdirSync(calls, { recursive: true });
    const path = join(calls, `${id}.opus`);
    const bytes = Buffer.from("OggS recording bytes");
    writeFileSync(path, bytes);
    startCallRecord(dir, id, Date.now(), "agent");
    endCallRecord(dir, id, Date.now(), 1, path);
    const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false });
    await channel.listen();
    const token = channel.store.redeem(channel.store.newPairCode(), "phone")!.token;
    const url = `http://127.0.0.1:${channel.port}/call/audio?id=${id}`;
    try {
      assert.equal((await fetch(url)).status, 401);
      const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, range: "bytes=5-12" } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("content-type"), "audio/ogg");
      assert.equal(response.headers.get("content-range"), `bytes 5-12/${bytes.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(5, 13));
    } finally {
      channel.stop();
    }
  }));

it("saves a call that a crash cut, with its words, audio and length, and leaves older recordings alone", () =>
  withDir("kou-call-crash-", async (dir) => {
    const [cut, old] = ["call-00000000-0000-4000-8000-000000000002", "call-00000000-0000-4000-8000-000000000003"];
    const startedAt = Date.now() - 60_000;
    const recording = recordCall(dir, cut, startedAt, "user", "other-chat");
    recording.mic(Buffer.alloc(32_000 * 5, 1), startedAt + 5000);
    recording.turn({ role: "user", text: "book the table", at: startedAt + 4000 });
    startCallRecord(dir, old, startedAt, "user");
    const oldTrack = join(dir, "calls", `${old}.mic.pcm`);
    writeFileSync(oldTrack, Buffer.alloc(64));
    const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false });
    channel.events.push({ kind: "call", callId: old, durationSeconds: 0, turns: [], audio: "incomplete" });
    const calls = () => channel.events.since(0).flatMap((event) => event.kind === "call" && event.callId === cut ? [event] : []);
    try {
      await channel.listen();
      await until(() => calls().length === 1, 8000);
      const [call] = calls();
      assert.deepEqual([call?.durationSeconds, call?.ending, call?.audio, call?.sessionId], [5, "interrupted", "ready", "other-chat"]);
      assert.deepEqual(call?.turns.map((turn) => turn.text), ["book the table"]);
      await until(() => !existsSync(join(dir, "calls", `${cut}.mic.pcm`)), 4000);
      assert.ok(existsSync(oldTrack), "a recording that already has its history is not touched");
      assert.equal(channel.events.since(0).filter((event) => event.kind === "call").length, 2);
    } finally {
      await channel.stop();
    }
  }));

it("streams a call as transcript, text deltas and one WAV per sentence", () =>
  withDir("kou-push-call-", async (dir) => {
    const r = await rig(dir, { dataDir: dir, transcribe: async () => "hola, ¿cómo estás?" });
    const spoken: string[] = [];
    r.channel.configureCall({
      turn: async (_text, run) => {
        run.onTextDelta("Hola. ");
        run.onTextDelta("Te escucho. ");
        return "Hola. Te escucho.";
      },
      speak: async (sentence) => {
        spoken.push(sentence);
        return new Uint8Array([82, 73, 70, 70]);
      },
    });
    const res = await fetch(`${r.base}/call?name=llamada.m4a`, {
      method: "POST",
      headers: { ...auth(r.token), "content-type": "audio/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    assert.equal(res.status, 200);
    const events = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; text?: string; delta?: string; data?: string });
    assert.deepEqual(
      events.map((e) => e.type),
      ["transcript", "text", "text", "audio", "audio", "done"],
      "the transcript, the deltas and the voice arrive in order",
    );
    assert.deepEqual(spoken, ["Hola.", "Te escucho."], "one sentence per voice chunk");
    assert.equal(events.at(-1)?.text, "Hola. Te escucho.");
    assert.equal(Buffer.from(events.find((e) => e.type === "audio")?.data ?? "", "base64").length, 4);
    r.close();
  }));
