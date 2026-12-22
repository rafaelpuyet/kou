// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationPhase } from "../../src/shared/dictation";

const voice = vi.hoisted(() => ({
  allowed: true,
  seconds: 0,
  startCalls: 0,
  stopCalls: 0,
  cancelCalls: 0,
  recorderOptions: null as unknown,
  onLevel: null as ((level: number) => void) | null,
  onPcm: null as ((samples: Int16Array) => void) | null,
}));

vi.mock("../../src/renderer/src/lib/voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/src/lib/voice")>();
  return {
    ...actual,
    requestMicrophonePermission: vi.fn(async () => voice.allowed),
    VoiceRecorder: class {
      constructor(options?: unknown) {
        voice.recorderOptions = options ?? null;
      }

      async start(onLevel?: (level: number) => void, onPcm?: (samples: Int16Array) => void) {
        voice.startCalls += 1;
        voice.onLevel = onLevel ?? null;
        voice.onPcm = onPcm ?? null;
      }

      setPaused(): void {}

      get seconds(): number {
        return voice.seconds;
      }

      stop() {
        voice.stopCalls += 1;
        return {
          bytes: new Uint8Array([1, 2, 3]),
          seconds: 2,
          mime: "audio/wav",
          peaks: [],
        };
      }

      cancel(): void {
        voice.cancelCalls += 1;
      }
    },
  };
});

import { DictationApp } from "../../src/renderer/src/dictation/DictationApp";
import { SPEECH, jsonResponse, longSpeech, mockFetch, processed, requestBodies, requestedPaths, reviewInput, sentBodies, setup, tone, wavBase64 } from "./dictation-widget-helpers";

function speak(samples: Int16Array): void {
  act(() => voice.onPcm?.(samples));
}

beforeEach(() => {
  voice.allowed = true;
  voice.seconds = 0;
  voice.startCalls = 0;
  voice.stopCalls = 0;
  voice.cancelCalls = 0;
  voice.recorderOptions = null;
  voice.onLevel = null;
  voice.onPcm = null;
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "kou");
});


describe("DictationApp", () => {
  it("starts recording from the shortcut and shows timer and waveform", async () => {
    const { fetchMock, requests } = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());
    expect(screen.queryByText("Recording…")).toBeNull();

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [prepareUrl, prepareInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(prepareUrl).toBe("http://127.0.0.1:8788/dictation/prepare");
    expect(prepareInit.method).toBe("POST");
    expect((prepareInit.headers as Record<string, string>).authorization).toBe("Bearer device-token");
    expect(reports).toEqual(["starting", "recording"]);
    expect(screen.getByText("00:00")).toBeTruthy();
    expect(document.querySelectorAll(".dictation-wave-bar")).toHaveLength(16);
    act(() => voice.onLevel?.(0.6));
    await waitFor(() => {
      const last = document.querySelectorAll<HTMLElement>(".dictation-wave-bar")[15];
      expect(last?.style.height).toBe("14px");
    });
    voice.seconds = 5;
    await waitFor(() => expect(screen.getByText("00:05")).toBeTruthy(), { timeout: 1500 });
    expect(requests).not.toHaveBeenCalled();
  });

  it("records until stop, reviews, edits and inserts the text", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola mundo" }),
      jsonResponse({ ok: true, text: "hola mundo" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    expect(voice.recorderOptions).toEqual({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
    speak(SPEECH);
    expect(requests).not.toHaveBeenCalled();
    emit("stop");

    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    expect(document.activeElement).toBe(reviewInput());
    expect(reports).toEqual(["starting", "recording", "transcribing", "review"]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([]);
    expect(bridge.instances.token).toHaveBeenCalledWith("local-1");

    fireEvent.change(reviewInput(), { target: { value: "Hola, mundo editado." } });
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(document.querySelector(".dictation-pill")?.textContent).toBe("Dictation finished");
    expect(reports).toEqual(["starting", "recording", "transcribing", "review", "sending", "done"]);
    expect(requestedPaths(fetchMock)).toEqual([
      "/dictation/prepare",
      "/dictation/transcribe",
      "/dictation/foreground",
      "/dictation/release",
      "/dictation/type",
    ]);
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(processed(SPEECH)), filename: "dictation.wav" },
    ]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([
      { text: "Hola, mundo editado.", window: 4242 },
    ]);
    const [url, init] = requests.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/dictation/transcribe");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer device-token");
  });

  it("waits for focus to return to the target window before typing", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: true, text: "hola" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    let releaseSending!: () => void;
    const baseReport = bridge.dictation.report.getMockImplementation()!;
    bridge.dictation.report.mockImplementation(async (phase: DictationPhase) => {
      if (phase === "sending") {
        await new Promise<void>((resolve) => {
          releaseSending = resolve;
        });
      }
      await baseReport(phase);
    });
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola"));
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(screen.getByText("Inserting…")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")).toEqual([]);

    act(() => releaseSending());
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola", window: 4242 }]);
  });

  it("cancels the review without inserting anything", async () => {
    const { fetchMock, requests } = mockFetch(jsonResponse({ ok: true, text: "hola mundo" }));
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    fireEvent.change(reviewInput(), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Insert" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".dictation-app")).toBeNull());
    expect(requestBodies(requests, "/dictation/type")).toEqual([]);
    expect(reports).toEqual(["starting", "recording", "transcribing", "review", "idle"]);
    await waitFor(() => expect(requestedPaths(fetchMock)).toContain("/dictation/release"));
    await waitFor(() =>
      expect(sentBodies(fetchMock, "/dictation/focus")).toEqual([{ window: 4242 }]),
    );
  });

  it("splits a long recording into final chunks cut at pauses without showing a fraction", async () => {
    const long = longSpeech();
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const requests = vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(jsonResponse({ ok: true, text: "mundo" }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, text: "hola mundo" }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/dictation/prepare")) return jsonResponse({ ok: true });
      if (url.endsWith("/dictation/release")) return jsonResponse({ ok: true });
      if (url.endsWith("/dictation/foreground")) return jsonResponse({ ok: true, window: 4242 });
      if (url.endsWith("/dictation/focus")) return jsonResponse({ ok: true });
      return requests(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(long);
    emit("stop");
    await waitFor(() => expect(screen.getByText("Transcribing…")).toBeTruthy());
    expect(screen.queryByText("Transcribing… 1/2")).toBeNull();
    expect(requests).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst(jsonResponse({ ok: true, text: "hola" }));
    });
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    const cleaned = processed(long);
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(cleaned.slice(0, 388000)), filename: "dictation.wav" },
      { audioBase64: wavBase64(cleaned.slice(388000)), filename: "dictation.wav" },
    ]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]);
  });

  it("normalizes quiet microphone audio before transcribing", async () => {
    const quiet = tone(1, 8000);
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: true, text: "hola" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(quiet);
    emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola"));
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(processed(quiet)), filename: "dictation.wav" },
    ]);
  });

  it("retries a failed chunk once before giving up", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: false, error: "provider down" }),
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: true, text: "hola" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola"), { timeout: 3000 });
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(reports).toEqual(["starting", "recording", "transcribing", "review", "sending", "done"]);
  });

  it("keeps finished chunks after a failure and resumes from the failed chunk on retry", async () => {
    const long = longSpeech();
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: false, error: "provider down" }),
      jsonResponse({ ok: false, error: "provider down" }),
      jsonResponse({ ok: true, text: "mundo" }),
      jsonResponse({ ok: true, text: "hola mundo" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(long);
    emit("stop");
    await waitFor(() =>
      expect(screen.getByText("Could not dictate: provider down")).toBeTruthy(),
    );
    expect(reports).toEqual(["starting", "recording", "transcribing", "failed"]);
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(3);

    emit("retry");
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    expect(voice.stopCalls).toBe(1);
    const bodies = requestBodies(requests, "/dictation/transcribe");
    expect(bodies).toHaveLength(4);
    expect(bodies[3]).toEqual({
      audioBase64: wavBase64(processed(long).slice(388000)),
      filename: "dictation.wav",
    });
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]);
  });

});
