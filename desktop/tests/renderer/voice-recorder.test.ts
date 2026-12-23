import { afterEach, expect, it, vi } from "vitest";
import { VoiceRecorder } from "../../src/renderer/src/lib/voice";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps what was said right before stopping or pausing and closes the audio with silence", async () => {
  vi.useFakeTimers();
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, getFloatTimeDomainData: vi.fn() });
  const processor = { ...node(), onaudioprocess: null as ((event: unknown) => void) | null };
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16000;
    destination = {};
    createMediaStreamSource = node;
    createAnalyser = node;
    createScriptProcessor = () => processor;
    close = async () => undefined;
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  const block = (value: number) =>
    processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(value) } });

  const recorder = new VoiceRecorder();
  await recorder.start();
  block(0.1);
  recorder.setPaused(true);
  block(0.2);
  vi.advanceTimersByTime(1000);
  block(0.9);
  recorder.setPaused(false);
  const stopped = recorder.stop();
  block(0.3);
  await vi.advanceTimersByTimeAsync(300);
  const { bytes } = await stopped;

  const pcm = new Int16Array(bytes.buffer, 44);
  expect(pcm.length).toBe(4096 * 3 + 8000);
  expect([0, 1, 2].map((index) => Math.round(((pcm[index * 4096] ?? 0) / 32767) * 10))).toEqual([1, 2, 3]);
  expect(pcm.subarray(4096 * 3).every((sample) => sample === 0)).toBe(true);
});
