// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { nextWords } from "../../src/renderer/src/dictation/widget/LiveText";
import { SPEECH, jsonResponse, mockFetch, requestBodies, requestedPaths, reviewInput, setup, tone } from "./dictation-widget-helpers";

function speak(samples: Int16Array): void {
  act(() => voice.onPcm?.(samples));
}

const clipboardWriteText = vi.fn(async () => undefined);

beforeEach(() => {
  voice.allowed = true;
  voice.seconds = 0;
  voice.startCalls = 0;
  voice.stopCalls = 0;
  voice.cancelCalls = 0;
  voice.recorderOptions = null;
  voice.onLevel = null;
  voice.onPcm = null;
  clipboardWriteText.mockReset();
  clipboardWriteText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(window, "kou");
});


describe("DictationApp", () => {
  it("shows an error when the microphone is denied", async () => {
    voice.allowed = false;
    const { fetchMock, requests } = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Could not access the microphone.")).toBeTruthy());
    expect(reports).toEqual(["starting", "error"]);
    expect(requests).not.toHaveBeenCalled();
  });

  it("cancels without transcribing", async () => {
    const { fetchMock, requests } = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Recording…")).toBeNull());
    expect(reports).toEqual(["starting", "recording", "idle"]);
    expect(voice.cancelCalls).toBeGreaterThan(0);
    expect(voice.stopCalls).toBe(0);
    expect(requests).not.toHaveBeenCalled();
    await waitFor(() => expect(requestedPaths(fetchMock)).toContain("/dictation/release"));
  });

  it("maps empty transcriptions and typing failures to errors", async () => {
    const { fetchMock } = mockFetch(
      jsonResponse({ ok: false, error: "no speech was recognized" }),
      jsonResponse({ ok: true, text: "algo" }),
      jsonResponse({ ok: false, error: "desktop input is not available" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByText("No speech was recognized.")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(reports).toEqual(["starting", "recording", "transcribing", "error"]);

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(screen.getByText("Could not dictate: desktop input is not available")).toBeTruthy(),
    );
    expect(reviewInput().value).toBe("algo");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(reports.at(-1)).toBe("review");
  });

  it("does not send silence or recordings shorter than 1 s to the model", async () => {
    const { fetchMock, requests } = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    for (const samples of [new Int16Array(12 * 16000), new Int16Array(8000).fill(30000)]) {
      emit("start");
      await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
      speak(samples);
      emit("stop");
      await waitFor(() => expect(screen.getByText("No speech was recognized.")).toBeTruthy());
    }
    expect(requestBodies(requests, "/dictation/transcribe")).toEqual([]);
  });

  it("keeps the edited text in review after a typing failure and retries or cancels it", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola mundo" }),
      jsonResponse({ ok: false, error: "blocked" }),
      new Error("network down"),
      jsonResponse({ ok: true, text: "hola mundo!" }),
      jsonResponse({ ok: true, text: "otra" }),
      new Error("still down"),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, reports, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    fireEvent.change(reviewInput(), { target: { value: "hola mundo!" } });
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(screen.getByText("Could not dictate: network down")).toBeTruthy(), {
      timeout: 3000,
    });
    expect(reviewInput().value).toBe("hola mundo!");
    expect(reports).toEqual(["starting", "recording", "transcribing", "sending", "review", "sending", "review"]);

    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    emit("recover");
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo!"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".dictation-app")).toBeNull());
    expect(voice.stopCalls).toBe(1);
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(1);
    expect(requestBodies(requests, "/dictation/type")).toEqual([
      { text: "hola mundo", window: 4242 },
      { text: "hola mundo!", window: 4242 },
      { text: "hola mundo!", window: 4242 },
    ]);

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    emit("stop");
    await waitFor(() => expect(screen.getByText("Could not dictate: still down")).toBeTruthy(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".dictation-app")).toBeNull());
    expect(reports.at(-1)).toBe("idle");
    expect(requestBodies(requests, "/dictation/transcribe")).toHaveLength(2);
    expect(requestBodies(requests, "/dictation/type")).toHaveLength(4);
  });

  it("leaves the whole text to copy when it could not be inserted in time, warning if part was written", async () => {
    const cases = [
      [{ ok: false, error: "inserting the text took too long" }, /could not be inserted in time/],
      [{ ok: false, error: "inserting the text took too long", partial: true }, /Part of the text may already be written/],
    ] as const;
    for (const [answer, message] of cases) {
      const { fetchMock } = mockFetch(jsonResponse({ ok: true, text: "hola mundo" }), jsonResponse(answer));
      vi.stubGlobal("fetch", fetchMock);
      const { bridge, emit } = setup();
      const { unmount } = render(<DictationApp />);
      await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());
      emit("start");
      await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
      speak(SPEECH);
      emit("stop");
      await waitFor(() => expect(screen.getByText(message)).toBeTruthy());
      expect(reviewInput().value).toBe("hola mundo");
      expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
      expect(window.localStorage.getItem("kou.dictation.draft.v1")).toContain("hola mundo");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      unmount();
    }
  });

  it("recovers an unsent edited dictation after a restart", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: true, text: "hola mundo" }),
      jsonResponse({
        ok: false,
        error: "computer: SendInput failed for keyboard input (the target window may be running as administrator)",
      }),
      jsonResponse({ ok: true, text: "hola mundo!" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const first = setup();
    render(<DictationApp />);
    await waitFor(() => expect(first.bridge.dictation.ready).toHaveBeenCalled());
    first.emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    first.emit("stop");
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo"));
    fireEvent.change(reviewInput(), { target: { value: "hola mundo!" } });
    await waitFor(() =>
      expect(
        screen.getByText(
          "The target window is running as administrator, so Kou cannot write to or paste into it automatically. Copy the text with Copy and paste it with Ctrl+V.",
        ),
      ).toBeTruthy(),
    );
    expect(reviewInput().value).toBe("hola mundo!");
    expect(clipboardWriteText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith("hola mundo!"));

    cleanup();
    const second = setup();
    render(<DictationApp />);
    await waitFor(() => expect(second.bridge.dictation.ready).toHaveBeenCalled());
    await waitFor(() => expect(reviewInput().value).toBe("hola mundo!"));
    expect(screen.getByText("Recovered text that was not inserted.")).toBeTruthy();
    expect(second.reports).toContain("review");

    second.emit("start");
    await waitFor(() =>
      expect(screen.getByText("Recovered text that was not inserted.")).toBeTruthy(),
    );
    expect(screen.queryByText("Recording…")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(requestBodies(requests, "/dictation/type")).toEqual([
      { text: "hola mundo", window: 4242 },
      { text: "hola mundo!" },
    ]);
  });

  it("only marks as new or corrected the words that changed", () => {
    const first = nextWords([], "ola mundo cruel");
    const second = nextWords(first, "hola mundo cruel");
    expect(second.map((word) => [word.text, word.fixed])).toEqual([["hola", true], ["mundo", false], ["cruel", false]]);
    expect(second.slice(1)).toEqual(first.slice(1));
    const third = nextWords(second, "hola mundo cruel y bello");
    expect(third.slice(0, 3)).toEqual(second);
    expect(third.slice(3).every((word) => !word.fixed)).toBe(true);
  });

  it("drops the preview on its way when the recording stops, so the final text does not wait for it", async () => {
    const { fetchMock, requests } = mockFetch();
    let dropped = false;
    requests.mockImplementation((_input: unknown, init: RequestInit) => {
      if (!String(init.body).includes('"preview":true')) return Promise.resolve(jsonResponse({ ok: true, text: "hola" }));
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => {
          dropped = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());
    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    speak(SPEECH);
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(1), { timeout: 3000 });
    emit("stop");
    await waitFor(() => expect(document.querySelector(".dictation-app.is-done")).toBeTruthy());
    expect(dropped).toBe(true);
  });

  it("shows the live text even when the server was not reachable at first", async () => {
    const { fetchMock } = mockFetch(new Error("connection refused"), jsonResponse({ ok: true, text: "hola" }));
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());
    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    bridge.instances.list.mockResolvedValueOnce({ instances: [], activeId: null }).mockRejectedValueOnce(new Error("not ready"));
    speak(SPEECH);
    await waitFor(() => expect(document.querySelector(".dictation-live")?.textContent?.trim()).toBe("hola"), { timeout: 9000 });
  }, 12_000);

  it("keeps the live text going after a failed preview and through a long stretch", async () => {
    const { fetchMock, requests } = mockFetch(
      jsonResponse({ ok: false, error: "busy" }),
      jsonResponse({ ok: true, text: "first part," }),
      jsonResponse({ ok: true, text: "second part" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { bridge, emit } = setup();
    render(<DictationApp />);
    await waitFor(() => expect(bridge.dictation.ready).toHaveBeenCalled());

    emit("start");
    await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
    const speech = tone(35, 30000);
    for (let second = 0; second < 35; second += 1) speech.fill(0, second * 16000, (second + 0.4) * 16000);
    speak(speech);
    await waitFor(() => expect(document.querySelector(".dictation-live")?.textContent?.trim()).toBe("first part, second part"), { timeout: 8000 });
    expect(requestBodies(requests, "/dictation/transcribe").every((body) => (body as { preview?: boolean }).preview)).toBe(true);
  }, 12_000);
});
