// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceFields } from "../../src/renderer/src/components/screens/VoiceFields";
import {
  DEFAULT_VOICE_DRAFT,
  type VoiceDraft,
} from "../../src/renderer/src/components/screens/voice";
import type { VoiceModelsStatus } from "../../src/renderer/src/api/models";

const voice = vi.hoisted(() => ({
  allowed: false,
  cancelled: 0,
  ready: Promise.resolve(),
  seconds: 0,
  recorders: [] as Array<{ options?: unknown; onPcm?: (samples: Int16Array) => void }>,
}));

vi.mock("../../src/renderer/src/lib/voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/src/lib/voice")>();
  return {
    ...actual,
    requestMicrophonePermission: vi.fn(async () => voice.allowed),
    VoiceRecorder: class {
      options: unknown;
      onPcm?: (samples: Int16Array) => void;
      constructor(options?: unknown) {
        this.options = options;
        voice.recorders.push(this);
      }
      async start(_onLevel?: unknown, onPcm?: (samples: Int16Array) => void): Promise<void> {
        this.onPcm = onPcm;
        await voice.ready;
      }
      setPaused(): void {}
      get seconds(): number {
        return voice.seconds;
      }
      stop() {
        return { bytes: new Uint8Array([1]), seconds: 1, mime: "audio/wav", peaks: [] };
      }
      cancel(): void {
        voice.cancelled += 1;
      }
    },
  };
});

afterEach(() => {
  cleanup();
  voice.recorders = [];
});

function setup(
  draft: VoiceDraft = DEFAULT_VOICE_DRAFT,
  extra: Partial<React.ComponentProps<typeof VoiceFields>> = {},
) {
  const onChange = vi.fn();
  render(<VoiceFields idPrefix="test" draft={draft} onChange={onChange} {...extra} />);
  return onChange;
}

describe("VoiceFields", () => {
  it("shows local voice controls, keeps an unknown language and selects transcription language", () => {
    const onChange = setup();
    expect((screen.getByLabelText("Engine") as HTMLSelectElement).value).toBe("phonon");
    const voiceSelect = screen.getByLabelText("Voice") as HTMLSelectElement;
    expect(voiceSelect.value).toBe("");
    expect(Array.from(voiceSelect.options).map((option) => option.textContent)).toEqual([
      "Default",
      "Zoey",
      "Juniper",
      "Easton",
      "Micah",
    ]);
    fireEvent.change(screen.getByLabelText("Voice language"), { target: { value: "es" } });
    expect(onChange).toHaveBeenCalledWith({ language: "es" });
    fireEvent.change(screen.getByLabelText("Speed"), { target: { value: "2" } });
    expect(onChange).toHaveBeenCalledWith({ speed: 2 });

    const stt = screen.getByLabelText("Transcription language") as HTMLSelectElement;
    expect(stt.options[0]?.textContent).toBe("Auto");
    fireEvent.change(stt, { target: { value: "es" } });
    expect(onChange).toHaveBeenCalledWith({ sttLanguage: "es" });

    cleanup();
    const switched = setup({ ...DEFAULT_VOICE_DRAFT, style: "Zoey" });
    fireEvent.change(screen.getByLabelText("Voice language"), { target: { value: "es" } });
    expect(switched).toHaveBeenCalledWith({ language: "es", style: "" });

    cleanup();
    setup({ ...DEFAULT_VOICE_DRAFT, language: "es", style: "Noa" });
    const voiceSelectEs = screen.getByLabelText("Voice") as HTMLSelectElement;
    expect(Array.from(voiceSelectEs.options).map((option) => option.value)).toEqual([
      "",
      "Noa",
      "Lucía-Sol",
      "Iker",
      "Marcos",
    ]);

    cleanup();
    setup({ ...DEFAULT_VOICE_DRAFT, language: "it", sttLanguage: "eu" });
    const voiceLang = screen.getByLabelText("Voice language") as HTMLSelectElement;
    expect(voiceLang.value).toBe("it");
    expect(Array.from(voiceLang.options).map((option) => option.value)).toContain("it");
    expect((screen.getByLabelText("Transcription language") as HTMLSelectElement).value).toBe("eu");
  });

  it("shows OpenAI-compatible voice fields and manages saved keys", () => {
    const onChange = setup({ ...DEFAULT_VOICE_DRAFT, engine: "openai" });
    expect(screen.queryByLabelText("Voice language")).toBeNull();
    expect(screen.getByText("Enter the base URL for the OpenAI-compatible voice.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://tts.example.test/v1" },
    });
    expect(onChange).toHaveBeenCalledWith({ openaiBaseUrl: "https://tts.example.test/v1" });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "tts-1" } });
    expect(onChange).toHaveBeenCalledWith({ openaiModel: "tts-1" });
    fireEvent.change(screen.getByLabelText("Voice"), { target: { value: "nova" } });
    expect(onChange).toHaveBeenCalledWith({ openaiVoice: "nova" });
    fireEvent.click(screen.getByLabelText("WAV"));
    expect(onChange).toHaveBeenCalledWith({ openaiFormat: "wav" });
    expect(screen.getByText("API key optional")).toBeTruthy();

    cleanup();
    const removed = setup({
      ...DEFAULT_VOICE_DRAFT,
      engine: "openai",
      openaiBaseUrl: "https://tts.example.test/v1",
      openaiModel: "tts-1",
      openaiHasKey: true,
      openaiClearKey: true,
    });
    expect(screen.getByText("The key will be removed when you save.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep key" }));
    expect(removed).toHaveBeenCalledWith({ openaiClearKey: false });
  });

  it("hides local controls for external engines and switches transcription providers", () => {
    setup({ ...DEFAULT_VOICE_DRAFT, engine: "piper", engines: ["phonon", "piper"] });
    expect(screen.queryByLabelText("Voice language")).toBeNull();
    expect(screen.getByText(/External engines use their own command/)).toBeTruthy();

    cleanup();
    const onChange = setup({ ...DEFAULT_VOICE_DRAFT, sttProvider: "openai", sttHasKey: true });
    expect(screen.getByText("Configured")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Local"));
    expect(onChange).toHaveBeenCalledWith({ sttProvider: "local" });
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(onChange).toHaveBeenCalledWith({ sttClearKey: true, sttApiKey: "" });

    cleanup();
    setup({ ...DEFAULT_VOICE_DRAFT, sttProvider: "openai" });
    expect(
      screen.getByText(
        "Sends audio to any OpenAI-compatible transcription service. The API key is optional.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Enter the base URL for the OpenAI-compatible transcription service."),
    ).toBeTruthy();
  });

  it("selects a local Cohere model and shows download status and retries", () => {
    const onChange = setup();
    const select = screen.getByLabelText("Local model") as HTMLSelectElement;
    expect(select.value).toBe("cohere-transcribe-2.0-nano");
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      "cohere-transcribe-2.0-nano",
      "cohere-transcribe-2.0",
    ]);
    fireEvent.change(select, { target: { value: "cohere-transcribe-2.0" } });
    expect(onChange).toHaveBeenCalledWith({ sttModel: "cohere-transcribe-2.0" });

    cleanup();
    const models: VoiceModelsStatus = {
      stt: { state: "downloading", progress: 0.42, model: "cohere-transcribe-2.0-nano", error: "" },
      tts: { state: "ready", progress: null, model: "phonon", error: "" },
    };
    setup(DEFAULT_VOICE_DRAFT, { models });
    expect(screen.getByText("Downloading 42%")).toBeTruthy();
    expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBe(0.42);

    cleanup();
    const onPrepare = vi.fn();
    setup(DEFAULT_VOICE_DRAFT, {
      models: {
        stt: { state: "error", progress: null, model: "cohere-transcribe-2.0-nano", error: "offline" },
        tts: { state: "idle", progress: null, model: "phonon", error: "" },
      },
      onPrepare,
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry download" }));
    expect(onPrepare).toHaveBeenCalledWith({ sttModel: "cohere-transcribe-2.0-nano" });
  });

  it("runs the voice test with the current draft and reports failures", async () => {
    const testVoice = vi.fn().mockResolvedValue({ ok: false, error: "HTTP 500" });
    setup(DEFAULT_VOICE_DRAFT, { testVoice });
    fireEvent.click(screen.getByRole("button", { name: "Test voice" }));
    await waitFor(() => expect(screen.getByText("Test failed: HTTP 500")).toBeTruthy());
    expect(testVoice).toHaveBeenCalledWith(DEFAULT_VOICE_DRAFT, "Hello, this is a voice test.");

    const custom = screen.getByLabelText("Custom test text");
    fireEvent.change(custom, { target: { value: "  Good morning  " } });
    fireEvent.click(screen.getByRole("button", { name: "Test voice" }));
    await waitFor(() =>
      expect(testVoice).toHaveBeenLastCalledWith(DEFAULT_VOICE_DRAFT, "Good morning"),
    );
  });

  it("reports a microphone error and shows transcription test recording time", async () => {
    const testStt = vi.fn();
    setup(DEFAULT_VOICE_DRAFT, { testStt });
    fireEvent.click(screen.getByRole("button", { name: "Test transcription" }));
    await waitFor(() => expect(screen.getByText("Microphone unavailable.")).toBeTruthy());
    expect(testStt).not.toHaveBeenCalled();

    voice.allowed = true;
    voice.seconds = 2.6;
    fireEvent.click(screen.getByRole("button", { name: "Test transcription" }));
    await waitFor(() => expect(screen.getByText("Recording… 0:02")).toBeTruthy());
    voice.seconds = 65.6;
    await waitFor(() => expect(screen.getByText("Recording… 1:05")).toBeTruthy());
  });

  it("releases the microphone when the screen closes while it is still opening", async () => {
    voice.allowed = true;
    voice.cancelled = 0;
    let open = () => {};
    voice.ready = new Promise((resolve) => {
      open = resolve;
    });
    setup(DEFAULT_VOICE_DRAFT, { testStt: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Test transcription" }));
    await waitFor(() => expect(voice.recorders).toHaveLength(1));
    cleanup();
    open();
    await waitFor(() => expect(voice.cancelled).toBe(1));
  });
});
