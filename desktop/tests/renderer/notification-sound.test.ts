// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeParam {
  value = 0;
  setValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
}

class FakeNode {
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

class FakeOscillator extends FakeNode {
  type = "";
  frequency = new FakeParam();
  start = vi.fn();
  stop = vi.fn();
  onended: (() => void) | null = null;
}

function installFakeAudio(options: { resume?: () => Promise<void> } = {}) {
  class FakeAudioContext {
    static instances: FakeAudioContext[] = [];
    state = "suspended";
    currentTime = 1;
    destination = new FakeNode();
    gains: FakeGain[] = [];
    oscillators: FakeOscillator[] = [];
    resume = vi.fn(() => options.resume?.() ?? Promise.resolve());
    createGain = vi.fn(() => {
      const gain = new FakeGain();
      this.gains.push(gain);
      return gain;
    });
    createOscillator = vi.fn(() => {
      const oscillator = new FakeOscillator();
      this.oscillators.push(oscillator);
      return oscillator;
    });
    constructor() {
      FakeAudioContext.instances.push(this);
    }
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
  return { FakeAudioContext };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("notification chime", () => {
  it("does nothing when WebAudio is unavailable", async () => {
    vi.stubGlobal("AudioContext", undefined);
    const { playNotificationChime } = await import("../../src/renderer/src/lib/sound");
    expect(() => playNotificationChime()).not.toThrow();
  });

  it("plays both chimes, reuses the audio context and disconnects after playing", async () => {
    const { FakeAudioContext } = installFakeAudio();
    const { playNotificationChime, playActionChime } = await import(
      "../../src/renderer/src/lib/sound"
    );

    playNotificationChime();
    const context = FakeAudioContext.instances[0]!;
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.oscillators).toHaveLength(2);
    const master = context.gains[0]!;
    context.oscillators.at(-1)?.onended?.();
    expect(master.disconnect).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(master.disconnect).toHaveBeenCalledTimes(1);

    playNotificationChime();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(context.oscillators).toHaveLength(4);

    playActionChime();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(context.oscillators).toHaveLength(7);
  });

  it("does not cut the notes when the context resumes late and releases a blocked context", async () => {
    let releaseResume: (() => void) | undefined;
    const { FakeAudioContext } = installFakeAudio({
      resume: () =>
        new Promise<void>((resolve) => {
          releaseResume = () => {
            const context = FakeAudioContext.instances[0];
            if (context) context.state = "running";
            resolve();
          };
        }),
    });
    const { playNotificationChime } = await import("../../src/renderer/src/lib/sound");
    playNotificationChime();
    const context = FakeAudioContext.instances[0]!;
    const master = context.gains[0]!;
    vi.advanceTimersByTime(5_000);
    expect(master.disconnect).not.toHaveBeenCalled();
    releaseResume?.();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(5_000);
    expect(master.disconnect).not.toHaveBeenCalled();
    context.oscillators.at(-1)?.onended?.();
    expect(master.disconnect).toHaveBeenCalledTimes(1);

    const blocked = FakeAudioContext.instances[0]!;
    const masterIndex = blocked.gains.length;
    playNotificationChime();
    const blockedMaster = blocked.gains[masterIndex]!;
    vi.advanceTimersByTime(10_000);
    expect(blockedMaster.disconnect).toHaveBeenCalledTimes(1);
  });
});
