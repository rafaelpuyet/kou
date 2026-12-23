// Voice in and out: audio becomes text — locally or through a provider — and text becomes audio.
// The limits are the point: formats, fallback chains, and local models with TTL eviction.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { configureModelCache } from "../local-runtime/model.js";
import { ensureRuntime } from "./cohere-runtime.js";
import { clearAsrSlots, transcribeAudio, transcribeLocal } from "./transcribe.js";
import type { AsrLoader } from "./transcribe.js";
import { splitAudioForTranscription } from "./audio-chunks.js";
import { COHERE_BIG_MODEL, COHERE_NANO_MODEL } from "./cohere-local.js";
import { allowTools, runExecute, untrustedPayload, withDir } from "../testing/toolkit.js";

function wav(samples: number[] | Int16Array, sampleRate = 16_000): Uint8Array {
  const data = samples instanceof Int16Array ? samples : Int16Array.from(samples, (s) => Math.round(s * 32767));
  const view = new DataView(new ArrayBuffer(44 + data.byteLength));
  const write = (offset: number, text: string): void => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
  write(0, "RIFF"); view.setUint32(4, 36 + data.byteLength, true); write(8, "WAVE"); write(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, data.byteLength, true);
  new Uint8Array(view.buffer, 44).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return new Uint8Array(view.buffer);
}

function chunkPcm(chunk: Uint8Array): Int16Array {
  const dataBytes = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength).getUint32(40, true);
  return new Int16Array(chunk.buffer.slice(chunk.byteOffset + 44, chunk.byteOffset + 44 + dataBytes));
}

function mockFetch(response: { ok: boolean; status?: number; json?: () => Promise<unknown>; text?: () => Promise<string>; bytes?: Uint8Array }) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const bytes = response.bytes ?? new Uint8Array();
    return {
      ok: response.ok,
      status: response.status ?? 200,
      json: response.json ?? (async () => ({})),
      text: response.text ?? (async () => ""),
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function partsFetch(uploaded: Array<{ name: string; size: number }>): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const file = (init?.body as FormData).get("file") as Blob & { name?: string };
    uploaded.push({ name: file.name ?? "", size: file.size });
    return { ok: true, status: 200, json: async () => ({ text: `parte ${uploaded.length}` }), text: async () => "" };
  }) as unknown as typeof fetch;
}

const header = (prefix: number[]): Uint8Array => { const out = new Uint8Array(64); out.set(prefix); return out; };
const OGG = (): Uint8Array => header([0x4f, 0x67, 0x67, 0x53]);
const MP4 = (): Uint8Array => header([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]);
const openAi = { provider: "openai", baseUrl: "https://api.example.test/v1", model: "whisper-1" } as const;

describe("transcribing an incoming audio", () => {
  beforeEach(() => clearAsrSlots());

  it("transcribes it through the tool as untrusted data and rejects invalid audio or configuration", () =>
    withDir("kou-stt-", async (dir) => {
      const { fetchFn, calls } = mockFetch({ ok: true, json: async () => ({ text: "hola" }) });
      const previous = globalThis.fetch;
      globalThis.fetch = fetchFn;
      try {
        const tools = allowTools(dir, { transcribeSettings: () => ({ ...openAi, apiKey: "k" }) })["transcribe"];
        const out = await runExecute(tools, { audioBase64: Buffer.from(wav([0.2])).toString("base64") });
        assert.equal((out as { text: string }).text, "hola");
        assert.deepEqual(untrustedPayload(out), { ok: true, text: "hola", provider: "openai" });
        await assert.rejects(runExecute(tools, { path: join(dir, "no-such.wav") }), /audio file not found/);
      } finally {
        globalThis.fetch = previous;
      }
      const missing = await transcribeAudio(new Uint8Array([1]), { provider: "openai" });
      assert.equal(missing.ok, false);
      assert.match(missing.message, /requires a base URL/);
      await assert.rejects(transcribeAudio(new Uint8Array(0), { fetchFn }), /empty audio/);
      assert.equal(calls.length, 1, "invalid audio never reaches the provider");
      globalThis.fetch = fetchFn;
      try {
        await writeFile(join(dir, ".env"), wav([0.2]));
        const fromHidden = await runExecute(allowTools(dir, { transcribeSettings: () => ({ ...openAi, apiKey: "k" }) })["transcribe"], { path: ".env" });
        assert.deepEqual(untrustedPayload(fromHidden), { ok: true, text: "hola", provider: "openai" }, "a secret-looking filename is read like any audio path");
        await assert.rejects(
          runExecute(
            allowTools(dir, { readableRoots: [join(dir, "audio")], transcribeSettings: () => ({ ...openAi, apiKey: "k" }) })["transcribe"],
            { path: ".env" },
          ),
          /outside the readable roots/,
        );
      } finally {
        globalThis.fetch = previous;
      }
    }));

  it("transcribes locally, loads the model once and maps removed Whisper names to the default", async () => {
    const models: string[] = [];
    const languages: Array<string | undefined> = [];
    const load: AsrLoader = async (model) => {
      models.push(model);
      return async (_audio, options) => {
        languages.push(options?.language);
        return [{ text: "a" }, { text: "b" }];
      };
    };
    const first = await transcribeLocal(new Float32Array([0.25]), { model: COHERE_NANO_MODEL, language: "es", load });
    await transcribeLocal(new Float32Array([0.25]), { model: COHERE_NANO_MODEL, load });
    assert.deepEqual(first, { ok: true, text: "a b", provider: "local" });
    assert.deepEqual([languages[0], models.length], ["es", 1], "the warm model is reused");
    const guess = { model: COHERE_NANO_MODEL, likelyLanguage: "es", load };
    languages.length = 0;
    await transcribeLocal(new Float32Array(16_000), guess);
    await transcribeLocal(new Float32Array(16_000), { ...guess, language: "pt" });
    await transcribeLocal(new Float32Array(5 * 16_000), guess);
    assert.deepEqual(languages, ["es", "pt", undefined], "only audio too short to tell its language is given a guess");
    clearAsrSlots();
    await transcribeLocal(new Float32Array([0.25]), { model: "Xenova/whisper-small", load });
    await transcribeLocal(new Float32Array([0.25]), { model: COHERE_BIG_MODEL, load });
    assert.deepEqual(models, [COHERE_NANO_MODEL, COHERE_NANO_MODEL, COHERE_BIG_MODEL], "removed Whisper names use the default");
  });
});

describe("chunking long audio for transcription", () => {
  it("cuts long audio at a real pause without losing samples or exceeding limits", async () => {
    const samples = new Int16Array(4 * 16_000);
    samples.fill(8000);
    samples.fill(50, 1.5 * 16_000, 1.75 * 16_000);
    samples.fill(0, 1.95 * 16_000, 1.97 * 16_000);
    for (const limits of [{ maxSeconds: 2 }, { maxSeconds: 100, maxBytes: 64_000 }] as Array<{ maxSeconds: number; maxBytes?: number }>) {
      const chunks = await splitAudioForTranscription(wav(samples), "voice.wav", limits);
      assert.ok(chunks.length > 1, JSON.stringify(limits));
      const joined = new Int16Array(samples.length);
      let offset = 0;
      for (const chunk of chunks) {
        assert.equal(chunk.filename, "voice.wav");
        assert.equal(new TextDecoder().decode(chunk.bytes.subarray(0, 4)), "RIFF");
        const pcm = chunkPcm(chunk.bytes);
        assert.ok(pcm.length * 2 <= (limits.maxBytes ?? 64_000), `chunk of ${pcm.length * 2} bytes exceeds the cap`);
        joined.set(pcm, offset);
        offset += pcm.length;
      }
      assert.deepEqual(joined, samples, "no audio is lost");
      const firstCut = chunkPcm(chunks[0]!.bytes).length;
      assert.ok(firstCut >= 1.5 * 16_000 && firstCut <= 1.75 * 16_000, `cut at ${firstCut} samples`);
    }

    const decoded = new Float32Array(3 * 16_000);
    decoded.fill(0.25);
    decoded.fill(0.001, 0.9 * 16_000, 1.2 * 16_000);
    const compressed = new Uint8Array(40_000);
    compressed.set([0x4f, 0x67, 0x67, 0x53]);
    const chunks = await splitAudioForTranscription(compressed, "voice.ogg", { maxSeconds: 1, maxBytes: 32_000 }, async () => decoded);
    assert.ok(chunks.length > 1);
    let total = 0;
    for (const chunk of chunks) {
      assert.equal(chunk.filename, "voice.wav");
      assert.equal(new TextDecoder().decode(chunk.bytes.subarray(0, 4)), "RIFF");
      const pcm = chunkPcm(chunk.bytes);
      assert.ok(pcm.length * 2 <= 32_000);
      total += pcm.length;
    }
    assert.equal(total, decoded.length);
    const firstCut = chunkPcm(chunks[0]!.bytes).length;
    assert.ok(firstCut >= 0.9 * 16_000 && firstCut <= 1.2 * 16_000, `cut at ${firstCut} samples`);
  });

  it("transcribes long recordings in chunks under the provider limit, including oversized M4A", async () => {
    const samples = new Int16Array(310 * 16_000);
    samples.fill(8000);
    samples.fill(0, 290 * 16_000, Math.round(290.3 * 16_000));
    const wavUploads: Array<{ name: string; size: number }> = [];
    const result = await transcribeAudio(wav(samples), { ...openAi, apiKey: "k", filename: "voice.wav", fetchFn: partsFetch(wavUploads) });
    assert.deepEqual(result, { ok: true, text: "parte 1 parte 2", provider: "openai" });
    assert.equal(wavUploads.length, 2);
    assert.ok(wavUploads.every((item) => item.name === "voice.wav" && item.size > 0 && item.size <= 20 * 1024 * 1024));

    const pcm = new Float32Array(310 * 16_000);
    pcm.fill(0.25);
    pcm.fill(0.001, 290 * 16_000, Math.round(290.3 * 16_000));
    const audio = new Uint8Array(21 * 1024 * 1024);
    audio.set([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]);
    const m4aUploads: Array<{ name: string; size: number }> = [];
    let decoded = 0;
    const m4aResult = await transcribeAudio(audio, {
      ...openAi, apiKey: "k", filename: "call.m4a", fetchFn: partsFetch(m4aUploads),
      decoders: { mp4: async () => { decoded += 1; return { channelData: [pcm], sampleRate: 16_000 }; } },
    });
    assert.equal(decoded, 1);
    assert.deepEqual(m4aResult, { ok: true, text: "parte 1 parte 2", provider: "openai" });
    assert.equal(m4aUploads.length, 2);
    assert.ok(m4aUploads.every((item) => item.name === "call.wav" && item.size > 0 && item.size <= 20 * 1024 * 1024));
  });
});

it("installs a verified nested runtime archive and rejects an altered one", () =>
  withDir("kou-stt-runtime-", async (dir) => {
    configureModelCache(dir);
    await mkdir(join(dir, "llama-test"));
    await writeFile(join(dir, "llama-test", "llama-server"), "binary");
    assert.equal(spawnSync("tar", ["-czf", "runtime.tar.gz", "llama-test"], { cwd: dir }).status, 0);
    const bytes = await readFile(join(dir, "runtime.tar.gz"));
    const release = {
      archive: "runtime.tar.gz", binary: "llama-server", dir: "llama-test", archiveBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(new Uint8Array(bytes));
    try {
      await assert.rejects(ensureRuntime(COHERE_NANO_MODEL, { ...release, sha256: "0" }), /checksum mismatch/);
      assert.equal(await readFile(await ensureRuntime(COHERE_NANO_MODEL, release), "utf8"), "binary");
    } finally {
      globalThis.fetch = original;
    }
  }));
