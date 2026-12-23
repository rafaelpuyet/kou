import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { PushChannel } from "./channel.js";
import { withDir } from "../../testing/toolkit.js";
import type { MemoryModelsStatus } from "../../memory/search/provisioning.js";
import type { VoiceModelsStatus } from "../../voice/provisioning.js";

const MEMORY_MODELS: MemoryModelsStatus = {
  embedder: { state: "downloading", progress: 0.4, model: "onnx-community/Qwen3-Embedding-0.6B-ONNX" },
  reranker: { state: "ready", progress: 1, model: "onnx-community/Qwen3-Reranker-0.6B-ONNX" },
};

const VOICE_MODELS: VoiceModelsStatus = {
  stt: { state: "downloading", progress: 0.25, model: "cohere-transcribe-2.0-nano" },
  tts: { state: "ready", progress: null, model: "phonon" },
};

async function post(base: string, path: string, body: unknown, token = ""): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function pairedChannel(dir: string, options: ConstructorParameters<typeof PushChannel>[0]): Promise<{
  channel: PushChannel;
  base: string;
  token: string;
}> {
  const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, ...options });
  const base = `http://127.0.0.1:${await channel.listen()}`;
  const pair = await post(base, "/pair", { code: channel.store.newPairCode(), name: "Test phone" });
  assert.equal(pair.status, 200);
  const { token } = (await pair.json()) as { token: string };
  return { channel, base, token };
}

it("serves memory preparation behind device auth", () =>
  withDir("kou-memory-channel-", async (dir) => {
    const calls: unknown[] = [];
    const { channel, base, token } = await pairedChannel(dir, {
      memory: {
        prepare: (options) => {
          calls.push(options);
          return MEMORY_MODELS;
        },
      },
    });
    try {
      assert.equal((await post(base, "/memory/prepare", {})).status, 401);
      const prepare = await post(base, "/memory/prepare", { embedderModel: "onnx-community/Qwen3-Embedding-0.6B-ONNX", reranker: true }, token);
      assert.equal(prepare.status, 200);
      assert.deepEqual(await prepare.json(), { ok: true, models: MEMORY_MODELS });
      for (const body of [{ reranker: "yes" }, { extra: true }]) {
        assert.equal((await post(base, "/memory/prepare", body, token)).status, 400);
      }
      assert.deepEqual(calls, [{ embedderModel: "onnx-community/Qwen3-Embedding-0.6B-ONNX", reranker: true }]);
    } finally {
      channel.stop();
    }
  }));

it("serves voice test and prepare routes behind device auth", () =>
  withDir("kou-voice-channel-", async (dir) => {
    const calls: Array<{ kind: string; payload: unknown }> = [];
    const { channel, base, token } = await pairedChannel(dir, {
      voice: {
        testSpeak: async (text, settings) => {
          calls.push({ kind: "speak", payload: { text, settings } });
          if (text === "fail") return { ok: false, error: "OpenAI-compatible TTS HTTP 500: boom" };
          return { ok: true, audio: new Uint8Array([82, 73, 70, 70]), format: "wav" };
        },
        testTranscribe: async (audio, filename, settings) => {
          calls.push({ kind: "transcribe", payload: { bytes: [...audio], filename, settings } });
          return { ok: true, text: "hola", provider: "openai" };
        },
        prepare: (options) => {
          calls.push({ kind: "prepare", payload: options });
          return VOICE_MODELS;
        },
      },
    });
    try {
      assert.equal((await post(base, "/voice/prepare", {})).status, 401);
      const prepare = await post(base, "/voice/prepare", { sttModel: "cohere-transcribe-2.0", tts: true }, token);
      assert.deepEqual(await prepare.json(), { ok: true, models: VOICE_MODELS });
      const speak = await post(base, "/voice/test", { text: "hola", settings: { provider: "openai" } }, token);
      assert.equal(speak.status, 200);
      assert.equal(speak.headers.get("content-type"), "audio/wav");
      assert.deepEqual([...new Uint8Array(await speak.arrayBuffer())], [82, 73, 70, 70]);
      const failedSpeak = await post(base, "/voice/test", { text: "fail", settings: {} }, token);
      assert.equal(failedSpeak.status, 422);
      assert.deepEqual(await failedSpeak.json(), { ok: false, error: "OpenAI-compatible TTS HTTP 500: boom" });
      const transcribe = await post(base, "/voice/test/transcribe", {
        audioBase64: Buffer.from([1, 2, 3]).toString("base64"),
        filename: "sample.wav",
        settings: { provider: "openai" },
      }, token);
      assert.deepEqual(await transcribe.json(), { ok: true, text: "hola", provider: "openai" });
      for (const [path, body] of [
        ["/voice/prepare", { extra: true }],
        ["/voice/test", { text: "hola", settings: [] }],
        ["/voice/test/transcribe", { audioBase64: "AQ==", extra: true }],
      ] as const) {
        assert.equal((await post(base, path, body, token)).status, 400, path);
      }
      const noBody = await fetch(`${base}/voice/prepare`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
      assert.equal(noBody.status, 200);
      assert.deepEqual(calls.pop(), { kind: "prepare", payload: {} });
      assert.deepEqual(calls, [
        { kind: "prepare", payload: { sttModel: "cohere-transcribe-2.0", tts: true } },
        { kind: "speak", payload: { text: "hola", settings: { provider: "openai" } } },
        { kind: "speak", payload: { text: "fail", settings: {} } },
        { kind: "transcribe", payload: { bytes: [1, 2, 3], filename: "sample.wav", settings: { provider: "openai" } } },
      ]);
    } finally {
      channel.stop();
    }
  }));

it("accepts long audio and call uploads above the regular attachment cap", () =>
  withDir("kou-audio-upload-", async (dir) => {
    const sizes: number[] = [];
    const { channel, base, token } = await pairedChannel(dir, {
      transcribe: async (audio) => {
        sizes.push(audio.byteLength);
        return "hola";
      },
    });
    channel.receive(async () => {});
    channel.configureCall({ turn: async () => "ok", speak: async () => new Uint8Array([82, 73, 70, 70]) });
    try {
      const bytes = new Uint8Array(51 * 1024 * 1024);
      bytes.set([82, 73, 70, 70]);
      const uploaded = await fetch(`${base}/upload?name=voice.wav`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "audio/wav" },
        body: bytes,
      });
      assert.equal(uploaded.status, 202);
      const deadline = Date.now() + 5000;
      while (sizes.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(sizes, [bytes.byteLength]);

      const callBytes = new Uint8Array(51 * 1024 * 1024);
      const call = await fetch(`${base}/call?name=llamada.wav`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "audio/wav" },
        body: callBytes,
      });
      assert.equal(call.status, 200);
      assert.match(await call.text(), /"type":"transcript","text":"hola"/);
      assert.equal(sizes[1], callBytes.byteLength);
    } finally {
      channel.stop();
    }
  }));
