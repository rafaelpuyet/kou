// Voice in and out: audio becomes text — locally or through a provider — and text becomes audio.
// The limits are the point: formats, fallback chains, and local models with TTL eviction.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { clearAsrSlots, decodeAudio, detectContainer, holdAsr, transcribeAudio, transcribeLocal, warmAsr } from "./transcribe.js";
import type { AsrLoader } from "./transcribe.js";
import { COHERE_BIG_MODEL, COHERE_NANO_MODEL, cohereServerArgs, listsVulkanDevice, runtimeRelease, transcribeCohereSamples } from "./cohere-local.js";
import { phononDurationDelta } from "./phonon-runtime.js";
import { residentPhonon } from "./phonon-resident.js";
import { phononModelSpec, phononRuntimeRelease, phononVoiceSpec } from "./phonon-release.js";
import { createSpeakTool, defaultVoiceSettings, synthesizeVoiceBytes, testSynthesize } from "./speak.js";
import type { PhononRunner } from "./speak.js";
import { runExecute, withDir } from "../testing/toolkit.js";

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

function phononStub(): {
  runner: PhononRunner;
  calls: Array<{ dataDir: string; text: string; language: string; voice: string; speed: number; output: string }>;
} {
  const calls: Array<{ dataDir: string; text: string; language: string; voice: string; speed: number; output: string }> = [];
  const runner: PhononRunner = async (input) => {
    calls.push({ dataDir: input.dataDir, text: input.text, language: input.language, voice: input.voice, speed: input.speed, output: input.output });
    await writeFile(input.output, new Uint8Array([82, 73, 70, 70]));
    return { voice: input.voice || "default" };
  };
  return { runner, calls };
}

const header = (prefix: number[]): Uint8Array => { const out = new Uint8Array(64); out.set(prefix); return out; };
const OGG = (): Uint8Array => header([0x4f, 0x67, 0x67, 0x53]);
const MP4 = (): Uint8Array => header([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]);
const openAi = { provider: "openai", baseUrl: "https://api.example.test/v1", model: "whisper-1" } as const;

describe("the formats", () => {
  beforeEach(() => clearAsrSlots());

  it("decodes WAV, Ogg/Opus and MP3 locally and refuses the rest naming the reason", async () => {
    const pcm = () => ({ channelData: [new Float32Array([0.1, 0.2])], sampleRate: 16_000 });
    const used: string[] = [];
    const seams = { ogg: async () => { used.push("ogg"); return pcm(); }, mp3: async () => { used.push("mp3"); return pcm(); } };
    const rows: Array<[string, Uint8Array, ReturnType<typeof detectContainer>, boolean]> = [
      ["wav", wav([0.5, -0.5]), "wav", true], ["ogg", OGG(), "ogg", true],
      ["mp3 with id3", header([0x49, 0x44, 0x33]), "mp3", true], ["mp3 frame", header([0xff, 0xfb, 0x90, 0x00]), "mp3", true],
      ["aac", header([0xff, 0xf1, 0x50, 0x80]), "aac", false], ["m4a", MP4(), "mp4", false],
      ["unknown", new Uint8Array([1, 2, 3, 4]), undefined, false],
    ];
    for (const [label, bytes, container, local] of rows) {
      assert.equal(detectContainer(bytes), container, label);
      if (local) assert.ok((await decodeAudio(bytes, seams)).length > 0, label);
      else await assert.rejects(decodeAudio(bytes, seams), /only WAV, Ogg\/Opus and MP3 are decoded locally/, label);
    }
    assert.deepEqual(used, ["ogg", "mp3", "mp3"], "each local format goes to its own decoder, never WAV");
  });

  it("sends M4A/AAC untouched to a configured provider and refuses it when only local is configured", async () => {
    const { fetchFn, calls } = mockFetch({ ok: true, json: async () => ({ text: "remoto" }) });
    const bytes = MP4();
    const remote = await transcribeAudio(bytes, {
      ...openAi, apiKey: "k", filename: "note.m4a", fetchFn,
      loadAsr: async () => { throw new Error("the local decoder must not run"); },
    });
    assert.deepEqual(remote, { ok: true, text: "remoto", provider: "openai" });
    const file = (calls[0]?.init?.body as FormData).get("file") as Blob & { name?: string };
    assert.deepEqual([file.name, new Uint8Array(await file.arrayBuffer())], ["note.m4a", bytes]);

    let localCalled = false;
    const local = await transcribeAudio(MP4(), {
      provider: "local",
      loadAsr: async () => { localCalled = true; return async () => ({ text: "never" }); },
    });
    assert.equal(localCalled, false, "local decoding is skipped for M4A");
    assert.equal(local.ok, false);
    if (!local.ok) {
      assert.equal(local.reason, "unsupported-format");
      assert.match(local.message, /M4A\/AAC audio needs an OpenAI-compatible STT provider/);
    }
  });

  it("sends the generic request, reports provider failures and empty speech, and chooses or falls back by configuration", async () => {
    const local = async () => async () => ({ text: "local" });
    const remote = mockFetch({ ok: true, json: async () => ({ text: "openai" }) });
    const down = (() => Promise.reject(new Error("openai down"))) as unknown as typeof fetch;
    const base = { env: {}, baseUrl: openAi.baseUrl, model: openAi.model };

    assert.deepEqual(await transcribeAudio(wav([0.5]), { env: {}, provider: "auto", loadAsr: local }), { ok: true, text: "local", provider: "local" });
    assert.deepEqual(await transcribeAudio(wav([0.5]), { ...base, provider: "auto", fetchFn: remote.fetchFn }), { ok: true, text: "openai", provider: "openai" });
    assert.deepEqual(await transcribeAudio(wav([0.5]), { ...base, provider: "local", loadAsr: local }), { ok: true, text: "local", provider: "local" });
    assert.equal(remote.calls.length, 1);
    assert.deepEqual(await transcribeAudio(wav([0.5]), { ...base, provider: "openai", loadAsr: local, fetchFn: down }), { ok: true, text: "local", provider: "local" }, "a failed provider falls back to local");
    clearAsrSlots();
    const localDown: AsrLoader = async () => { throw new Error("local down"); };
    assert.deepEqual(
      await transcribeAudio(wav([0.5]), { ...base, provider: "local", apiKey: "sk-test", loadAsr: localDown, fetchFn: remote.fetchFn }),
      { ok: true, text: "openai", provider: "openai" }, "a local failure falls back to a configured remote",
    );
    clearAsrSlots();
    const allDown = await transcribeAudio(wav([0.5]), { ...base, provider: "openai", fetchFn: down, loadAsr: localDown });
    assert.equal(allDown.ok, false);
    if (!allDown.ok) {
      assert.equal(allDown.reason, "provider-failed");
      assert.match(allDown.message, /openai: openai down/);
      assert.match(allDown.message, /local: local down/);
    }

    clearAsrSlots();
    const left = new AbortController();
    const abandoned: AsrLoader = async () => async (_audio, { signal }) => {
      left.abort();
      signal?.throwIfAborted();
      return { text: "late" };
    };
    await assert.rejects(transcribeAudio(wav([0.5]), { ...base, provider: "local", loadAsr: abandoned, fetchFn: remote.fetchFn, signal: left.signal }), { name: "AbortError" });
    assert.equal(remote.calls.length, 2, "nobody waits any more, so no other provider is asked");
    clearAsrSlots();

    for (const baseUrl of ["https://api.example.test", "https://api.example.test/v1/", "https://api.example.test/v1"]) {
      const { fetchFn, calls } = mockFetch({ ok: true, json: async () => ({ text: "genérico" }) });
      const result = await transcribeAudio(wav([0.2]), { ...openAi, baseUrl, language: "es", apiKey: "", filename: "sample.wav", fetchFn });
      assert.deepEqual(result, { ok: true, text: "genérico", provider: "openai" }, baseUrl);
      assert.equal(calls[0]?.url, "https://api.example.test/v1/audio/transcriptions");
      const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["Authorization"], undefined, "no key means no Authorization header");
      const form = calls[0]?.init?.body as FormData;
      assert.deepEqual(["model", "language", "response_format"].map((key) => form.get(key)), ["whisper-1", "es", "json"]);
      assert.equal((form.get("file") as File).name, "sample.wav");
    }
    const keyed = mockFetch({ ok: true, json: async () => ({ text: "con clave" }) });
    await transcribeAudio(wav([0.2]), { ...openAi, apiKey: "sk-test", fetchFn: keyed.fetchFn });
    const headers = (keyed.calls[0]?.init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers["Authorization"], "Bearer sk-test");
    const noModel = await transcribeAudio(wav([0.2]), { provider: "openai", baseUrl: openAi.baseUrl, fallback: false });
    assert.equal(noModel.ok, false);
    if (!noModel.ok) assert.match(noModel.message, /requires a model/);

    const failed = await transcribeAudio(new Uint8Array([1]), {
      ...openAi, apiKey: "k", fetchFn: mockFetch({ ok: false, status: 500, text: async () => "boom" }).fetchFn,
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.message, /HTTP 500: boom/);
    const empty = await transcribeAudio(new Uint8Array([1]), {
      ...openAi, apiKey: "k", fallback: false, fetchFn: mockFetch({ ok: true, json: async () => ({ text: "   " }) }).fetchFn,
    });
    assert.deepEqual(empty, { ok: false, reason: "no-speech", message: "no speech was recognized" });
  });
});

describe("the outgoing voice", () => {
  it("speaks with the shipped local engine or a configured engine and names the one it cannot find", () =>
    withDir("kou-speak-engine-", async (dir) => {
      const { runner, calls } = phononStub();
      const settings = defaultVoiceSettings({ provider: "phonon", voice: "Noa", language: "es" });
      const disabled = (await runExecute(createSpeakTool({ dataDir: dir, settings }), { text: "hola" })) as { ok: boolean; message: string };
      assert.equal(disabled.ok, false);
      assert.match(disabled.message, /disabled in tests/);
      const spoke = (await runExecute(createSpeakTool({ dataDir: dir, settings, phonon: runner }), { text: "hola" })) as { ok: boolean; format: string; bytes: number; voice: string; provider: string };
      assert.deepEqual([spoke.ok, spoke.format, spoke.bytes, spoke.voice, spoke.provider], [true, "wav", 4, "Noa/es", "phonon"]);
      assert.deepEqual([calls[0]?.dataDir, calls[0]?.text, calls[0]?.language, calls[0]?.voice, calls[0]?.speed], [dir, "hola", "es", "Noa", 1.0]);
      assert.ok(calls[0]?.output.endsWith(".wav"));
      assert.equal(existsSync(join(dir, "voice", "phonon")), false, "the injected runner never downloads the runtime");

      await writeFile(join(dir, "engine.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[3], Buffer.from([82, 73, 70, 70]));', "utf-8");
      const engineSettings = defaultVoiceSettings({
        provider: "local",
        providers: { local: { command: process.execPath, args: ["engine.mjs", "{text}", "{output}"], format: "wav" } },
      });
      const engine = (await runExecute(createSpeakTool({ dataDir: dir, settings: engineSettings }), { text: "hola" })) as { ok: boolean; path: string; format: string; bytes: number };
      assert.deepEqual([engine.ok, engine.format, engine.bytes, engine.path.endsWith(".wav")], [true, "wav", 4, true], "an external engine writes the file");

      const unknown = (await runExecute(createSpeakTool({ dataDir: dir, settings: defaultVoiceSettings({ provider: "nope" }) }), { text: "hola" })) as { ok: boolean; reason: string; message: string };
      assert.deepEqual([unknown.ok, unknown.reason, /voice\.providers/.test(unknown.message), /no voice engine named "nope"/.test(unknown.message)], [false, "engine-unavailable", true, true]);
      const edge = (await runExecute(createSpeakTool({ dataDir: dir, settings: defaultVoiceSettings({ provider: "edge" }) }), { text: "hola" })) as { ok: boolean; reason: string; message: string };
      assert.deepEqual([edge.ok, edge.reason, /Edge TTS was removed/.test(edge.message)], [false, "engine-unavailable", true]);
    }));

  it("falls back to Phonon when the chosen engine fails and reports all failures", () =>
    withDir("kou-speak-fallback-", async (dir) => {
      const { runner } = phononStub();
      const broken = defaultVoiceSettings({
        provider: "broken",
        providers: { broken: { command: process.execPath, args: ["-e", "process.exit(1)", "{output}"], format: "wav" } },
      });
      const spoke = (await runExecute(createSpeakTool({ dataDir: dir, settings: broken, phonon: runner }), { text: "hola" })) as { ok: boolean; provider: string };
      assert.deepEqual([spoke.ok, spoke.provider], [true, "phonon"]);
      const kept = await readdir(join(dir, "voice"));
      const live = await synthesizeVoiceBytes("hola", broken, dir, { phonon: runner });
      assert.deepEqual(await readdir(join(dir, "voice")), kept, "call audio is not left on disk");
      assert.deepEqual([live.format, [...live.audio]], ["wav", [82, 73, 70, 70]]);
      const said: string[] = [];
      const elsewhere = defaultVoiceSettings({ language: "es-CL", voice: "alloy" });
      await synthesizeVoiceBytes("- **Listo** 👍 [guía](https://example.com)", elsewhere, dir, {
        phonon: async (request) => { said.push(request.text, request.language, request.voice); return runner(request); },
      });
      assert.deepEqual(said, ["**Listo** guía", "es", ""], "a choice the engine does not know still speaks");
      await assert.rejects(synthesizeVoiceBytes("👍 …", broken, dir, { phonon: runner }), /nothing to pronounce/);

      const failing = mockFetch({ ok: false, status: 500, text: async () => "boom" });
      const openAiVoice = defaultVoiceSettings({
        provider: "openai",
        openai: { baseUrl: "https://tts.example.test/v1", apiKey: "", model: "tts-1", voice: "alloy", format: "wav" },
      });
      const fallback = (await runExecute(createSpeakTool({ dataDir: dir, settings: openAiVoice, phonon: runner, fetchFn: failing.fetchFn }), { text: "hola" })) as { ok: boolean; provider: string };
      assert.deepEqual([fallback.ok, fallback.provider], [true, "phonon"]);
      const noSeam = (await runExecute(createSpeakTool({ dataDir: dir, settings: openAiVoice, fetchFn: failing.fetchFn }), { text: "hola" })) as { ok: boolean; message: string };
      assert.equal(noSeam.ok, false);
      assert.match(noSeam.message, /HTTP 500: boom/);
      assert.match(noSeam.message, /local voice failed/);
    }));

  it("reuses the shared resident Phonon worker for the speak tool and the voice test", () =>
    withDir("kou-speak-resident-", async (dir) => {
      const resident = residentPhonon as unknown as { runAside: PhononRunner };
      const originalRun = resident.runAside;
      const originalTestContext = process.env["NODE_TEST_CONTEXT"];
      const calls: Array<{ text: string; output: string }> = [];
      resident.runAside = async (input) => {
        calls.push({ text: input.text, output: input.output });
        await writeFile(input.output, new Uint8Array([82, 73, 70, 70]));
        return { voice: input.voice || "default" };
      };
      try {
        delete process.env["NODE_TEST_CONTEXT"];
        const settings = defaultVoiceSettings({ provider: "phonon", voice: "Noa", language: "es" });
        const spoke = (await runExecute(createSpeakTool({ dataDir: dir, settings }), { text: "hola" })) as { ok: boolean; bytes: number; provider: string };
        const tested = await testSynthesize("prueba", settings, dir);
        assert.deepEqual([spoke.ok, spoke.provider, spoke.bytes], [true, "phonon", 4]);
        assert.equal(tested.ok, true);
        if (tested.ok) assert.deepEqual([...tested.audio], [82, 73, 70, 70]);
        assert.deepEqual(calls.map((call) => call.text), ["hola", "prueba"]);
        assert.ok(calls.every((call) => call.output.endsWith(".wav")));
        assert.deepEqual(calls.map((call) => existsSync(call.output)), [true, false], "only a spoken message keeps its file");
      } finally {
        resident.runAside = originalRun;
        if (originalTestContext === undefined) delete process.env["NODE_TEST_CONTEXT"];
        else process.env["NODE_TEST_CONTEXT"] = originalTestContext;
      }
    }));

  it("sends the OpenAI-compatible speech request and requests WAV directly for live calls", () =>
    withDir("kou-speak-openai-", async (dir) => {
      const { fetchFn, calls } = mockFetch({ ok: true, bytes: new Uint8Array([1, 2, 3, 4]) });
      const settings = defaultVoiceSettings({
        provider: "openai",
        openai: { baseUrl: "https://tts.example.test", apiKey: "sk-tts", model: "gpt-4o-mini-tts", voice: "nova", format: "mp3" },
      });
      const saved = await testSynthesize("hola", settings, dir, { fetchFn });
      assert.equal(saved.ok, true);
      assert.equal(calls[0]?.url, "https://tts.example.test/v1/audio/speech");
      const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
      assert.deepEqual([headers["Authorization"], headers["content-type"]], ["Bearer sk-tts", "application/json"]);
      assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { model: "gpt-4o-mini-tts", input: "hola", voice: "nova", response_format: "mp3" });
      if (saved.ok) assert.equal(saved.format, "mp3");

      const live = await synthesizeVoiceBytes("hola", settings, dir, { fetchFn });
      assert.deepEqual([live.format, [...live.audio]], ["wav", [1, 2, 3, 4]]);
      assert.equal(JSON.parse(String(calls[1]?.init?.body)).response_format, "wav", "calls ask the provider for WAV directly");
    }));
});

describe("the local Phonon catalog", () => {
  it("maps speed, languages, voices and platforms to Phonon settings", () => {
    assert.deepEqual(
      [phononDurationDelta(1), phononDurationDelta(1.3), phononDurationDelta(0.5), phononDurationDelta(3)],
      ["", "-0.23", "0.50", "-0.50"],
    );
    assert.equal(phononModelSpec("es").repo, "ldenoue/phonon-40m-es");
    assert.throws(() => phononModelSpec("ko"), /does not support language "ko"/);
    assert.equal(phononVoiceSpec("es", "noa")?.file, "b6FvJAiokjdqIti4.safetensors");
    assert.equal(phononVoiceSpec("es", "Iker")?.id, "t-_TS1e-0GzDAX02");
    assert.equal(phononVoiceSpec("es", "Unknown"), undefined);
    assert.match(phononRuntimeRelease("win32", "x64")?.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(phononRuntimeRelease("aix", "ppc64"), undefined);
  });
});

describe("the local model", () => {
  beforeEach(() => clearAsrSlots());

  it("keeps a held local model loaded past the idle TTL and evicts it after release", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let release: (() => void) | undefined;
    try {
      let loads = 0;
      const load: AsrLoader = async () => {
        loads += 1;
        return async () => ({ text: "ok" });
      };
      release = holdAsr(COHERE_NANO_MODEL);
      await warmAsr(COHERE_NANO_MODEL, { load });
      mock.timers.tick(120_000);
      await transcribeLocal(new Float32Array([0.25]), { model: COHERE_NANO_MODEL, load });
      assert.equal(loads, 1, "the held model stays loaded past the TTL");
      release();
      mock.timers.tick(60_001);
      await transcribeLocal(new Float32Array([0.25]), { model: COHERE_NANO_MODEL, load });
      assert.equal(loads, 2, "after release the idle TTL evicts it again");
    } finally {
      release?.();
      mock.timers.reset();
      clearAsrSlots();
    }
  });

  it("sends local Cohere audio to llama-server in chunks of at most 35 s and joins the text", async () => {
    const samples = new Float32Array(104 * 16_000);
    samples.fill(0.25);
    samples.fill(0, Math.round(34.4 * 16_000), Math.round(34.6 * 16_000));
    samples.fill(0, Math.round(69.4 * 16_000), Math.round(69.6 * 16_000));
    const calls: Array<{ url: string; form: FormData; size: number }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      calls.push({ url: String(url), form, size: (form.get("file") as Blob).size });
      return { ok: true, status: 200, json: async () => ({ text: `parte ${calls.length}` }), text: async () => "" };
    }) as unknown as typeof fetch;
    for (const model of [COHERE_NANO_MODEL, COHERE_BIG_MODEL]) {
      calls.length = 0;
      const text = await transcribeCohereSamples(samples, "es", { baseUrl: "http://127.0.0.1:9999/", model, fetchFn });
      assert.equal(text, "parte 1 parte 2 parte 3");
      assert.equal(calls.length, 3);
      for (const call of calls) {
        assert.equal(call.url, "http://127.0.0.1:9999/v1/audio/transcriptions");
        assert.deepEqual(["model", "language", "response_format", "temperature"].map((key) => call.form.get(key)), [model, "es", "json", "0"]);
        assert.ok(call.size > 44 && call.size <= 44 + 35 * 16_000 * 2, `chunk of ${call.size} bytes`);
      }
    }
  });

  it("prefers Vulkan on Windows for layers and runtime, keeping CPU as fallback", () => {
    const base = { decoderPath: "d.gguf", mmprojPath: "m.gguf", port: 9999, threads: 8 };
    const cpu = cohereServerArgs({ ...base, variant: "cpu" });
    const vulkan = cohereServerArgs({ ...base, variant: "vulkan" });
    assert.equal(cpu.includes("-ngl"), false);
    assert.equal(vulkan[vulkan.indexOf("-ngl") + 1], "99");
    assert.deepEqual(vulkan.filter((arg) => arg !== "-ngl" && arg !== "99"), cpu);
    const vulkanRuntime = runtimeRelease("win32", "vulkan");
    const cpuRuntime = runtimeRelease("win32", "cpu");
    assert.ok(vulkanRuntime.archiveBytes > cpuRuntime.archiveBytes);
    assert.notEqual(vulkanRuntime.dir, cpuRuntime.dir, "both runtimes can stay extracted side by side");
    assert.throws(() => runtimeRelease("linux", "vulkan"), /not available/);
    assert.match(runtimeRelease("linux", "cpu", "arm64").archive, /arm64/);
    assert.throws(() => runtimeRelease("darwin", "cpu", "x64"), /not available on darwin-x64/);
    assert.equal(listsVulkanDevice("Available devices:\n  Vulkan0: NVIDIA GeForce GTX 1070 Ti (8273 MiB, 7472 MiB free)\n"), true);
    assert.equal(listsVulkanDevice("Available devices:\n"), false);
  });
});
