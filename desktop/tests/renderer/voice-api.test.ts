import { afterEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";

afterEach(() => {
  vi.unstubAllGlobals();
});

function api() {
  return new KouApi({ baseUrl: "http://127.0.0.1:8788", token: "device-token" });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("voice API client", () => {
  it("posts the TTS test draft and returns audio bytes with the format", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([82, 73, 70, 70]), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await api().voiceTest("hello", {
      provider: "openai",
      openai: { baseUrl: "https://tts.example.test/v1", model: "tts-1", voice: "nova" },
    });
    expect(result).toEqual({ ok: true, audio: new Uint8Array([82, 73, 70, 70]), format: "wav" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/voice/test");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer device-token");
    expect(JSON.parse(String(init.body))).toEqual({
      text: "hello",
      settings: {
        provider: "openai",
        openai: { baseUrl: "https://tts.example.test/v1", model: "tts-1", voice: "nova" },
      },
    });
  });

  it("returns the server error from failed TTS and transcription tests", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ok: false, error: "HTTP 401: bad key" }, 422)),
    );
    expect(await api().voiceTest("hello", {})).toEqual({
      ok: false,
      error: "HTTP 401: bad key",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ok: false, error: "OpenAI-compatible STT HTTP 500: boom" })),
    );
    expect(await api().voiceTestTranscribe(new Uint8Array([1]), "test.wav", {})).toEqual({
      ok: false,
      error: "OpenAI-compatible STT HTTP 500: boom",
    });
  });

  it("sends the transcription test sample as base64 and parses the result", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: true, text: "hola", provider: "openai" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await api().voiceTestTranscribe(new Uint8Array([1, 2, 3]), "test.wav", {
      provider: "openai",
      baseUrl: "https://stt.example.test/v1",
      model: "whisper-1",
    });
    expect(result).toEqual({ ok: true, text: "hola", provider: "openai" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/voice/test/transcribe");
    expect(JSON.parse(String(init.body))).toEqual({
      audioBase64: "AQID",
      filename: "test.wav",
      settings: {
        provider: "openai",
        baseUrl: "https://stt.example.test/v1",
        model: "whisper-1",
      },
    });
  });

  it("requests local model preparation and parses the model status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        models: {
          stt: { state: "downloading", progress: 0.5, model: "cohere-transcribe-2.0" },
          tts: { state: "ready", progress: null, model: "phonon" },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const models = await api().voicePrepare({ sttModel: "cohere-transcribe-2.0", tts: true });
    expect(models.stt).toEqual({
      state: "downloading",
      progress: 0.5,
      model: "cohere-transcribe-2.0",
      error: "",
    });
    expect(models.tts.state).toBe("ready");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/voice/prepare");
    expect(JSON.parse(String(init.body))).toEqual({
      sttModel: "cohere-transcribe-2.0",
      tts: true,
    });
  });
});
