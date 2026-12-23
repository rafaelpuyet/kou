import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { join } from "node:path";
import { WebSocket } from "ws";
import { PushChannel } from "../push/channel.js";
import { EventQueue } from "../push/queue.js";
import { allowTools, runExecute, until, withDir } from "../../testing/toolkit.js";
import { withDb } from "../../session/store.js";

const voiceNote = readFileSync(new URL("../../testing/fixtures/call-hello.wav", import.meta.url));
const speech = voiceNote.subarray(44);

function silence(): Buffer {
  return Buffer.alloc(1024);
}

async function waitFor(ws: WebSocket, predicate: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for call event")), 8000);
    const onMessage = (raw: Buffer): void => {
      try {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (!predicate(event)) return;
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(event);
      } catch {
        // A non-JSON message is not a call event.
      }
    };
    ws.on("message", onMessage);
  });
}

function rejectionStatus(ws: WebSocket): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => { ws.terminate(); reject(new Error("the call was accepted")); });
    ws.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

function sendVoice(ws: WebSocket): void {
  for (let offset = 0; offset < speech.length; offset += 1024) ws.send(Buffer.from(speech.subarray(offset, offset + 1024)));
  for (let i = 0; i < 60; i += 1) ws.send(silence());
}

async function closeSocket(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close();
  });
}

async function connect(port: number, token: string, path = "/call/live"): Promise<WebSocket> {
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

describe("live call", () => {
  it("rings paired devices, admits one and saves the completed call, including silence", () =>
    withDir("kou-outbound-call-", async (dir) => {
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, callTimeout: 2000,
        transcribe: async () => "hello from the phone",
      });
      const context: string[] = [];
      channel.configureCall({
        turn: async (_text, run) => {
          context.push(run.context ?? "");
          run.onMessage?.("Hi.");
          return "";
        },
        speak: async () => voiceNote,
      });
      await channel.listen();
      const first = channel.store.redeem(channel.store.newPairCode(), "first")!;
      const second = channel.store.redeem(channel.store.newPairCode(), "second")!;
      const tools = allowTools(dir, { startCall: channel.ring.bind(channel) });
      const call = () => runExecute(tools["call"], { reason: "Decision due", context: "Bring the confirmed date." }) as Promise<{ id: string; answered: boolean }>;
      const row = (id: string) => withDb(dir, (db) => db.prepare("SELECT * FROM calls WHERE id = ?").get(id));
      let ws: WebSocket | undefined;
      try {
        const start = Date.now();
        const missed = await call();
        assert.equal(missed.answered, false);
        assert.ok(Date.now() - start < 8000);
        assert.equal(row(missed.id)?.["duration_ms"], 0);
        assert.ok(channel.events.since(0).some((e) => e.kind === "call" && e.callId === missed.id &&
          e.durationSeconds === 0 && e.initiatorKind === "agent"));

        const waiting = call();
        await until(() => channel.events.since(0).filter((event) => event.kind === "call-request").length === 2);
        const invite = channel.events.since(0).filter((event) => event.kind === "call-request").at(-1);
        assert.ok(invite?.kind === "call-request");
        const ringingStatus = await fetch(`http://127.0.0.1:${channel.port}/call/status`, {
          headers: { authorization: `Bearer ${first.token}` },
        });
        assert.deepEqual(await ringingStatus.json(), { available: true, busy: false, ringing: true });
        const url = `ws://127.0.0.1:${channel.port}/call/live?id=${invite.callId}`;
        const userCall = new WebSocket(`ws://127.0.0.1:${channel.port}/call/live`, {
          headers: { authorization: `Bearer ${second.token}` },
        });
        assert.equal(await rejectionStatus(userCall), 409, "a user call cannot start while an invitation is ringing");
        ws = await connect(channel.port, first.token, `/call/live?id=${invite.callId}`);
        await waitFor(ws, (event) => event.type === "listening");
        const other = new WebSocket(url, { headers: { authorization: `Bearer ${second.token}` } });
        assert.equal(await rejectionStatus(other), 409);
        const done = waitFor(ws, (event) => event.type === "done");
        sendVoice(ws);
        await done;
        assert.deepEqual(context, ["Decision due\n\nBring the confirmed date."]);
        ws.close();
        assert.deepEqual(await waiting, { id: invite.callId, answered: true });
        await until(() => channel.events.since(0).some((e) => e.kind === "call" && e.callId === invite.callId), 4000);
        const recording = channel.events.since(0).find((e) => e.kind === "call" && e.callId === invite.callId);
        assert.equal(recording?.kind, "call");
        assert.equal(recording?.initiatorKind, "agent");
        const endpoint = `http://127.0.0.1:${channel.port}/call/audio?id=${invite.callId}`;
        assert.equal((await fetch(endpoint)).status, 401);
        const audio = await fetch(endpoint, { headers: { authorization: `Bearer ${first.token}` } });
        assert.equal(audio.status, 200);
        const bytes = Buffer.from(await audio.arrayBuffer());
        if (spawnSync("ffmpeg", ["-version"]).status === 0) {
          assert.equal(bytes.subarray(0, 4).toString(), "OggS");
          assert.ok(bytes.includes(Buffer.from("OpusHead")));
          const partial = await fetch(endpoint, {
            headers: { authorization: `Bearer ${first.token}`, range: "bytes=0-3" },
          });
          assert.equal(partial.status, 206);
          assert.equal(partial.headers.get("content-range"), `bytes 0-3/${bytes.length}`);
          assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
        } else {
          assert.equal(recording?.audio, "ready");
          assert.equal(audio.headers.get("content-type"), "audio/wav");
          assert.deepEqual([bytes.subarray(0, 4).toString(), bytes.subarray(8, 12).toString()], ["RIFF", "WAVE"]);
          assert.ok(bytes.length > 44);
        }
        assert.ok(Number(row(invite.callId)?.["duration_ms"]) > 1000);
        assert.ok(row(invite.callId)?.["path"]);
      } finally {
        ws?.terminate();
        await channel.stop();
      }
    }));

  it("warms local voice and transcription when a call is announced and when it connects", () =>
    withDir("kou-call-warm-", async (dir) => {
      let warms = 0;
      let holds = 0;
      let releases = 0;
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, callTimeout: 150,
        transcribe: async () => "",
      });
      await channel.listen();
      const token = channel.store.redeem(channel.store.newPairCode(), "probe")!.token;
      const status = async (): Promise<{ available: boolean; busy: boolean; ringing: boolean }> => {
        const response = await fetch(`http://127.0.0.1:${channel.port}/call/status`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(response.status, 200);
        return (await response.json()) as { available: boolean; busy: boolean; ringing: boolean };
      };
      let ws: WebSocket | undefined;
      try {
        channel.configureCall({
          turn: async () => "",
          speak: async () => voiceNote,
          warm: async () => { warms += 1; },
          hold: () => { holds += 1; return () => { releases += 1; }; },
        });
        await new Promise((done) => setTimeout(done, 50));
        assert.equal(warms, 0, "configuring the call does not warm the voice before a call exists");
        const ringing = channel.ring("Reason", undefined, "agent");
        await until(() => warms === 1);
        assert.equal(holds, 0, "ringing warms without holding the model");
        const result = await ringing;
        assert.equal(result.answered, false);
        assert.equal(result.reason, "No device answered.");
        ws = await connect(channel.port, token);
        await waitFor(ws, (event) => event.type === "ready");
        await until(() => warms === 2);
        assert.deepEqual([holds, releases], [1, 0], "the connected call holds the transcription model");
        await closeSocket(ws);
        ws = undefined;
        await until(() => releases === 1);
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && (await status()).busy) {
          await new Promise((done) => setTimeout(done, 50));
        }
        assert.equal((await status()).busy, false);
        ws = await connect(channel.port, token);
        await waitFor(ws, (event) => event.type === "ready");
        await until(() => warms === 3);
        assert.deepEqual([holds, releases], [2, 1], "hanging up releases the model and the next call holds it again");
      } finally {
        ws?.terminate();
        await channel.stop();
      }
    }));

  it("reports whether a call can start and whether one is in progress", () =>
    withDir("kou-call-status-", async (dir) => {
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, transcribe: async () => "",
      });
      await channel.listen();
      const token = channel.store.redeem(channel.store.newPairCode(), "probe")!.token;
      const status = async (): Promise<{ available: boolean; busy: boolean; ringing: boolean }> => {
        const response = await fetch(`http://127.0.0.1:${channel.port}/call/status`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(response.status, 200);
        return (await response.json()) as { available: boolean; busy: boolean; ringing: boolean };
      };
      let ws: WebSocket | undefined;
      try {
        assert.equal((await fetch(`http://127.0.0.1:${channel.port}/call/status`)).status, 401);
        assert.deepEqual(await status(), { available: false, busy: false, ringing: false });
        channel.configureCall({ turn: async () => "", speak: async () => voiceNote });
        assert.deepEqual(await status(), { available: true, busy: false, ringing: false });
        ws = await connect(channel.port, token);
        await waitFor(ws, (event) => event.type === "listening");
        assert.deepEqual(await status(), { available: false, busy: true, ringing: false });
        await closeSocket(ws);
        ws = undefined;
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && !(await status()).available) {
          await new Promise((done) => setTimeout(done, 50));
        }
        assert.deepEqual(await status(), { available: true, busy: false, ringing: false });
      } finally {
        ws?.terminate();
        await channel.stop();
      }
    }));

  it("retranscribes continued speech once when the initial transcript is still pending", () =>
    withDir("kou-call-continuation-", async (dir) => {
      const clips: Uint8Array[] = [];
      let release!: (text: string) => void;
      const slow = new Promise<string>((resolve) => { release = resolve; });
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false,
        transcribe: async (audio) => {
          clips.push(audio);
          return clips.length === 1 ? slow : "whole request";
        },
      });
      const inputs: string[] = [];
      channel.configureCall({
        turn: async (text) => { inputs.push(text); return "OK."; },
        speak: async () => voiceNote,
      });
      await channel.listen();
      const device = channel.store.redeem(channel.store.newPairCode(), "test")!;
      const ws = await connect(channel.port, device.token);
      try {
        await waitFor(ws, (event) => event.type === "listening");
        const done = waitFor(ws, (event) => event.type === "done");
        sendVoice(ws);
        await until(() => clips.length === 1, 4000);
        sendVoice(ws);
        await done;
        assert.deepEqual(inputs, ["whole request"]);
        assert.equal(clips.length, 2);
        const first = clips[0]!.subarray(44);
        assert.ok(clips[1]!.length > first.length + 44);
        assert.deepEqual(clips[1]!.subarray(44, first.length + 44), first);
      } finally {
        release("stale request");
        await closeSocket(ws);
        await channel.stop();
      }
    }));

  it("keeps everything said when speech goes past 30 seconds or the call ends before the transcript", () =>
    withDir("kou-call-long-", async (dir) => {
      const releases: Array<() => void> = [];
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false,
        transcribe: () => {
          const text = `part ${releases.length + 1}`;
          return new Promise<string>((resolve) => releases.push(() => resolve(text)));
        },
      });
      const inputs: string[] = [];
      channel.configureCall({
        turn: async (text) => { inputs.push(text); return "OK."; },
        speak: async () => voiceNote,
      });
      await channel.listen();
      const device = channel.store.redeem(channel.store.newPairCode(), "test")!;
      const ws = await connect(channel.port, device.token);
      const sendLong = (): void => {
        for (let bytes = 0; bytes < 17 * 32_000; bytes += speech.length) {
          for (let offset = 0; offset + 1024 <= speech.length; offset += 1024) ws.send(Buffer.from(speech.subarray(offset, offset + 1024)));
        }
        for (let i = 0; i < 60; i += 1) ws.send(silence());
      };
      try {
        await waitFor(ws, (event) => event.type === "listening");
        sendLong();
        await until(() => releases.length === 1, 8000);
        sendLong();
        await until(() => releases.length === 2, 8000);
        const done = waitFor(ws, (event) => event.type === "done");
        releases[1]!();
        await until(() => releases.length === 3, 4000);
        releases[2]!();
        await done;
        assert.deepEqual(inputs, ["part 2 part 3"], "both stretches reach the agent, in order");

        sendVoice(ws);
        await until(() => releases.length === 4, 4000);
        await closeSocket(ws);
        const status = `http://127.0.0.1:${channel.port}/call/status`;
        const headers = { authorization: `Bearer ${device.token}` };
        while (((await (await fetch(status, { headers })).json()) as { busy: boolean }).busy) await new Promise((next) => setTimeout(next, 20));
        releases[3]!();
        await until(() => channel.events.since(0).some((event) => event.kind === "call"), 4000);
        const call = channel.events.since(0).find((event) => event.kind === "call");
        assert.ok(call?.kind === "call");
        assert.equal(call.turns.at(-1)?.text, "part 4", "the last sentence stays in the history");
        assert.equal(inputs.length, 1, "nothing is answered after hanging up");
      } finally {
        for (const release of releases) release();
        ws.terminate();
        await channel.stop();
      }
    }));

  it("detects speech, transcribes the utterance and streams the answer by sentence", () =>
    withDir("kou-live-call-", async (dir) => {
      const queue = new EventQueue(join(dir, "queue.json"));
      const channel = new PushChannel({
        port: 0, host: "127.0.0.1", dataDir: dir, queue, printPairing: false,
        transcribe: async () => "hola, ¿me escuchás?",
      });
      await channel.listen();
      const base = `http://127.0.0.1:${channel.port}`;
      const paired = await fetch(`${base}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: channel.store.newPairCode(), name: "probe" }),
      });
      const { token } = (await paired.json()) as { token: string };
      const spoken: string[] = [];
      let turnsStarted = 0;
      channel.configureCall({
        turn: async (_text, run) => {
          turnsStarted += 1;
          run.onProgress?.({ tool: "read", detail: "a.txt" });
          run.onToolInputDelta?.("send_message", '{"bubbles":[{"text":"Draft."},{}]}', "invalid");
          run.onToolInputDelta?.("send_message", '{"te', "call-1");
          run.onToolInputDelta?.("send_message", 'xt":"Hola."}', "call-1");
          run.onMessage?.("Hola.");
          run.onToolInputDelta?.("send_message", '{"text":"Te escucho."}', "call-2");
          run.onMessage?.("Te escucho.");
          return "Hola.\nTe escucho.";
        },
        speak: async (sentence) => {
          spoken.push(sentence);
          return new Uint8Array([82, 73, 70, 70]);
        },
      });

      const ws = await connect(channel.port, token);
      const ready = waitFor(ws, (e) => e.type === "ready");
      const listening = waitFor(ws, (e) => e.type === "listening");
      try {
        assert.equal((await ready)["listening"], false);
        await listening;
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(turnsStarted, 0, "a user call waits for the user instead of greeting first");
        const edges: string[] = [];
        ws.on("message", (raw) => {
          const event = JSON.parse(raw.toString()) as { type: string };
          if (event.type.startsWith("speech-")) edges.push(event.type);
        });
        const transcriptPromise = waitFor(ws, (e) => e.type === "transcript");
        const toolPromise = waitFor(ws, (e) => e.type === "tool");
        const donePromise = waitFor(ws, (e) => e.type === "done");
        sendVoice(ws);

        const transcript = await transcriptPromise;
        assert.deepEqual(edges.slice(-3), ["speech-pending", "speech-start", "speech-end"]);
        assert.equal(transcript.text, "hola, ¿me escuchás?");
        const tool = await toolPromise;
        assert.deepEqual([tool.tool, tool.detail], ["read", "a.txt"]);
        const done = await donePromise;
        assert.equal(done.text, "Te escucho.");
        const first = done.messages as { id: string }[];
        assert.equal(first.length, 2);
        const secondDone = waitFor(ws, (e) => e.type === "done");
        sendVoice(ws);
        const second = (await secondDone).messages as { id: string }[];
        assert.equal(new Set([...first, ...second].map((message) => message.id)).size, 4);
        assert.deepEqual(spoken, ["Hola.", "Te escucho.", "Hola.", "Te escucho."], "one voice chunk per sentence");
      } finally {
        await closeSocket(ws);
      }
      const hasCall = () => queue.since(0).some((event) => event.kind === "call");
      const deadline = Date.now() + 4000;
      while (!hasCall() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
      const call = queue.since(0).find((event) => event.kind === "call");
      assert.ok(call, "the call is recorded in the thread when it ends");
      assert.equal(call.durationSeconds >= 1, true);
      assert.deepEqual(
        call.turns.map((turn) => turn.role),
        ["user", "tool", "assistant", "assistant", "user", "tool", "assistant", "assistant"],
      );
      assert.deepEqual(
        call.turns.filter((turn) => turn.role === "assistant").map((turn) => turn.text),
        ["Hola.", "Te escucho.", "Hola.", "Te escucho."],
      );
      const response = await fetch(`${base}/history`, { headers: { authorization: `Bearer ${token}` } });
      const history = (await response.json()) as { messages: { kind: string; turns?: unknown[]; initiatorKind?: string }[] };
      const saved = history.messages.find((event) => event.kind === "call");
      assert.equal(saved?.initiatorKind, "user");
      assert.deepEqual(saved?.turns, call.turns);
      const recordedTool = call.turns.find((turn) => turn.role === "tool");
      assert.deepEqual(recordedTool && [recordedTool.tool, recordedTool.detail], ["read", "a.txt"]);
      channel.stop();
    }));
});
