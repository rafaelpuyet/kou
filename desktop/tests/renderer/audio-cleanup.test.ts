import { describe, expect, it } from "vitest";
import { cleanAudio } from "../../src/renderer/src/lib/audioCleanup";

const RATE = 16_000;

function noiseAndTone(seconds = 2): Int16Array {
  const out = new Int16Array(RATE * seconds);
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let index = 0; index < out.length; index += 1) {
    const time = index / RATE;
    const tone = time >= 0.7 && time < 1.3 ? 0.45 * Math.sin(2 * Math.PI * 440 * time) : 0;
    out[index] = Math.round((tone + 0.03 * random()) * 32767);
  }
  return out;
}

function rms(samples: Int16Array, from: number, to: number): number {
  let sum = 0;
  for (let index = from; index < to; index += 1) {
    const value = (samples[index] ?? 0) / 32768;
    sum += value * value;
  }
  return Math.sqrt(sum / Math.max(1, to - from));
}

function peak(samples: Int16Array): number {
  let highest = 0;
  for (const sample of samples) highest = Math.max(highest, Math.abs(sample));
  return highest;
}

describe("audio cleanup", () => {
  it("reduces background noise while keeping speech and normalizing the peak", () => {
    const input = noiseAndTone(2);
    const cleaned = cleanAudio(input, { trim: false });
    expect(Math.round((peak(cleaned) / 32768) * 100)).toBe(90);
    const noiseBefore = rms(input, 0, RATE / 2);
    const toneBefore = rms(input, RATE * 0.8, RATE * 1.2);
    const noiseAfter = rms(cleaned, 0, RATE / 2);
    const toneAfter = rms(cleaned, RATE * 0.8, RATE * 1.2);
    expect(noiseAfter / toneAfter).toBeLessThan((noiseBefore / toneBefore) * 0.5);
  });

  it("trims leading and trailing silence keeping padding", () => {
    const samples = noiseAndTone(2);
    const cleaned = cleanAudio(samples);
    expect(cleaned.length).toBeLessThan(samples.length);
    expect(Math.round((peak(cleaned) / 32768) * 100)).toBe(90);
  });
});
