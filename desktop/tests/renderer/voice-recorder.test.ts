// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVoiceRecording } from "../../src/renderer/src/components/chat/useVoiceRecording";
import { VoiceRecorder } from "../../src/renderer/src/lib/voice";

const drafts = vi.hoisted(() => new Map<string, Int16Array[]>());
vi.mock("../../src/renderer/src/session/voice-drafts", () => ({
  appendVoiceDraft: async (key: string, samples: Int16Array) => {
    drafts.set(key, [...(drafts.get(key) ?? []), samples]);
  },
  loadVoiceDraft: async (key: string) => drafts.get(key) ?? [],
  clearVoiceDrafts: async (key: string) => drafts.delete(key),
}));

const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, getFloatTimeDomainData: vi.fn() });
const processor = { ...node(), onaudioprocess: null as ((event: unknown) => void) | null };
const block = (value: number) =>
  processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(value) } });
/** The value of each recorded block, without the closing silence. */
const heard = (bytes: Uint8Array) => {
  const pcm = new Int16Array(bytes.buffer, 44);
  expect(pcm.subarray(-8000).every((sample) => sample === 0)).toBe(true);
  return Array.from({ length: (pcm.length - 8000) / 4096 }, (_, index) => Math.round(((pcm[index * 4096] ?? 0) / 32767) * 10));
};

beforeEach(() => {
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16000;
    destination = {};
    createMediaStreamSource = node;
    createAnalyser = node;
    createScriptProcessor = () => processor;
    close = async () => undefined;
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps what was said right before stopping or pausing and closes the audio with silence", async () => {
  vi.useFakeTimers();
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
  expect(heard((await stopped).bytes)).toEqual([1, 2, 3]);
});

it("brings an interrupted recording back paused, to continue it, retry it or drop it", async () => {
  const open = () => renderHook(() => useVoiceRecording({ draftKey: "chat" }));
  const first = open();
  await act(async () => void (await first.result.current.start()));
  for (let index = 0; index < 4; index += 1) block(0.1);
  first.unmount();

  const second = open();
  await waitFor(() => expect(second.result.current).toMatchObject({ recording: true, paused: true, seconds: 1 }));
  await act(async () => void (await second.result.current.resume()));
  expect(second.result.current.paused).toBe(false);
  block(0.2);
  const send = async () => {
    let bytes: Uint8Array = new Uint8Array();
    await act(async () => {
      bytes = (await second.result.current.stop())?.bytes ?? bytes;
    });
    return heard(bytes);
  };
  expect(await send()).toEqual([1, 1, 1, 1, 2]);

  act(() => second.result.current.restore());
  expect(second.result.current).toMatchObject({ recording: true, paused: true });
  expect(await send()).toEqual([1, 1, 1, 1, 2]);
  act(() => second.result.current.clearDraft());
  expect(drafts.size).toBe(0);
});
