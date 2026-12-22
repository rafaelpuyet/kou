import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { withDir } from "../../testing/toolkit.js";
import { auth, rig } from "../push-test-helpers.js";
import { PushChannel } from "../push/channel.js";
import { endCallRecord, startCallRecord } from "./recording.js";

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
