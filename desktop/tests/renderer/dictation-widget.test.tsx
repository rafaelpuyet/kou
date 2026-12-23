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

const liveText = () => document.querySelector(".dictation-live")?.textContent?.trim();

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
    await waitFor(() => expect(requestedPaths(fetchMock).sort()).toEqual(["/dictation/foreground", "/dictation/prepare"]));
    const [prepareUrl, prepareInit] = fetchMock.mock.calls.find(([url]) => String(url).endsWith("prepare")) as unknown as [string, RequestInit];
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

  it("records until stop and writes the text in the window where the person started", async () => {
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

    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(document.querySelector(".dictation-pill")?.textContent).toBe("Dictation finished");
    expect(bridge.instances.token).toHaveBeenCalledWith("local-1");
    expect(reports).toEqual(["starting", "recording", "transcribing", "sending", "done"]);
    const paths = requestedPaths(fetchMock);
    expect(paths.indexOf("/dictation/foreground")).toBeLessThan(paths.indexOf("/dictation/transcribe"));
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(processed(SPEECH)), filename: "dictation.wav" },
    ]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([
      { text: "hola mundo", window: 4242 },
    ]);
    const [url, init] = requests.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/dictation/transcribe");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer device-token");
  });

  it("shows what is being said without letting the preview decide the final text", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "ola mundo" }),
      jsonResponse({ ok: true, text: "hola mundo" }),
      jsonResponse({ ok: true, text: "hola mundo" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    await waitFor(() => expect(liveText()).toBe("ola mundo"), { timeout: 2000 });
    emit("stop");
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    const heard = requestBodies(requests, "/dictation/transcribe") as Array<{ preview?: boolean; audioBase64: string }>;
    expect(heard.map((body) => body.preview === true)).toEqual([true, false]);
    expect(heard.map((body) => body.audioBase64)).toEqual([wavBase64(processed(SPEECH), 0), wavBase64(processed(SPEECH))]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]);
  });

  it("keeps what is said until the microphone closes", async () => {
    const { fetchMock, requests } = mockFetch(jsonResponse({ ok: true, text: "hola mundo" }), jsonResponse({ ok: true, text: "hola mundo" }));
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());
    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    const speech = tone(2, 30000);
    speak(speech.slice(0, 16000));
    emit("stop");
    speak(speech.slice(16000));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy(), { timeout: 3000 });
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(processed(speech)), filename: "dictation.wav" },
    ]);
  });

  it("waits for focus to return to the target window before typing", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: false, error: "blocked" }),
      jsonResponse({ ok: true, text: "hola" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    let releaseSending!: () => void;
    const baseReport = bridge.dictation.report.getMockImplementation()!;
    bridge.dictation.report.mockImplementation(async (phase: DictationPhase) => {
      if (phase === "sending" && bridge.dictation.report.mock.calls.filter(([sent]) => sent === "sending").length > 1) {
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
    expect(requestBodies(requests, "/dictation/type")).toHaveLength(1);

    act(() => releaseSending());
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")[1]).toEqual({ text: "hola", window: 4242 });
  });

  it("cancels a text that could not be written", async () => {
    const { fetchMock, requests } = mockFetch(jsonResponse({ ok: true, text: "hola mundo" }), jsonResponse({ ok: false, error: "blocked" }));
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
    expect(requestBodies(requests, "/dictation/type")).toHaveLength(1);
    expect(reports).toEqual(["starting", "recording", "transcribing", "sending", "review", "idle"]);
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
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveFirst(jsonResponse({ ok: true, text: "hola" }));
    });
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    const cleaned = processed(long);
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(cleaned.slice(0, 388000)), filename: "dictation.wav" },
      { audioBase64: wavBase64(cleaned.slice(388000)), filename: "dictation.wav" },
    ]);
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]);
  });

  it("transcribes closed chunks while recording, so stopping only waits for the last one", async () => {
    const long = tone(39, 30000);
    long.fill(0, 24 * 16000, 24.5 * 16000);
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola" }),
      jsonResponse({ ok: true, text: "mundo" }),
      jsonResponse({ ok: true, text: "hola mundo" }),
    );
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      String(init?.body).includes('"preview":true') ? jsonResponse({ ok: false, error: "no speech was recognized" }) : fetchMock(input, init));
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(long);
    await waitFor(() => expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(1));
    expect(screen.getByText("Recording…")).toBeTruthy();
    emit("stop");
    await waitFor(() => expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]));
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([
      { audioBase64: wavBase64(processed(long.slice(0, 388000))), filename: "dictation.wav" },
      { audioBase64: wavBase64(processed(long.slice(388000))), filename: "dictation.wav" },
    ]);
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
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy(), { timeout: 3000 });
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(2);
    expect(reports).toEqual(["starting", "recording", "transcribing", "sending", "done"]);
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
    await waitFor(() => expect(screen.getByText("Could not dictate: provider down")).toBeTruthy(), { timeout: 3000 });
    expect(reports).toEqual(["starting", "recording", "transcribing", "failed"]);
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(3);

    emit("retry");
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(voice.stopCalls).toBe(1);
    const bodies = requestBodies(requests, "/dictation/transcribe");
    expect(bodies).toHaveLength(4);
    expect(bodies[3]).toEqual({
      audioBase64: wavBase64(processed(long).slice(388000)),
      filename: "dictation.wav",
    });
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")).toEqual([{ text: "hola mundo", window: 4242 }]);
  });

});
