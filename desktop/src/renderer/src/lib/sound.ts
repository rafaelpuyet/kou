let context: AudioContext | null = null;

const NOTES = [
  { frequency: 880, start: 0, duration: 0.3 },
  { frequency: 1318.51, start: 0.11, duration: 0.4 },
];

// Two pulses with a higher second beat: recognizable as "Kou needs you".
const ACTION_NOTES = [
  { frequency: 659.25, start: 0, duration: 0.2 },
  { frequency: 987.77, start: 0.15, duration: 0.24 },
  { frequency: 987.77, start: 0.42, duration: 0.36 },
];

function chimeContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  if (!context) {
    try {
      context = new AudioContext();
    } catch {
      return null;
    }
  }
  return context;
}

/** Plays both channels of a recording in both ears, until the returned function lets go of it. */
export function playInBothEars(audio: HTMLAudioElement): (() => void) | null {
  const ctx = chimeContext();
  if (!ctx) return null;
  const source = ctx.createMediaElementSource(audio);
  // Down to one channel is half the sum of both, so it always falls inside the curve.
  const mix = new WaveShaperNode(ctx, { curve: mixCurve(), channelCount: 1, channelCountMode: "explicit" });
  source.connect(mix).connect(ctx.destination);
  return () => {
    source.disconnect();
    mix.disconnect();
  };
}

/** One voice keeps the power it had in a single ear; two loud ones at once are rounded instead of clipped. */
function mixCurve(): Float32Array<ArrayBuffer> {
  const knee = Math.SQRT1_2;
  const room = 1 - knee;
  return Float32Array.from({ length: 4097 }, (_, index) => {
    const level = (index / 2048 - 1) * Math.SQRT2;
    const loud = Math.abs(level);
    return loud <= knee ? level : Math.sign(level) * (knee + room * Math.tanh((loud - knee) / room));
  });
}

/** Wakes the shared audio context, which may be suspended. */
export async function wakeAudio(): Promise<void> {
  await chimeContext()?.resume();
}

function playNotes(notes: typeof NOTES, volume: number): void {
  const ctx = chimeContext();
  if (!ctx) return;
  const start = ctx.currentTime + 0.02;
  const master = ctx.createGain();
  master.gain.value = volume;
  master.connect(ctx.destination);
  let last: OscillatorNode | null = null;
  for (const note of notes) {
    const oscillator = ctx.createOscillator();
    oscillator.type = "sine";
    oscillator.frequency.value = note.frequency;
    const envelope = ctx.createGain();
    envelope.gain.setValueAtTime(0.0001, start + note.start);
    envelope.gain.exponentialRampToValueAtTime(1, start + note.start + 0.018);
    envelope.gain.exponentialRampToValueAtTime(0.0001, start + note.start + note.duration);
    oscillator.connect(envelope);
    envelope.connect(master);
    oscillator.start(start + note.start);
    oscillator.stop(start + note.start + note.duration + 0.03);
    last = oscillator;
  }
  let cleaned = false;
  let guard: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (guard !== undefined) clearTimeout(guard);
    master.disconnect();
  };
  if (last) {
    last.onended = cleanup;
    // Safety net for a context that never resumes; a delayed resume cancels it so
    // the scheduled notes are not disconnected before they play.
    guard = setTimeout(cleanup, 10_000);
  }
  if (ctx.state === "suspended") {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state !== "suspended" && guard !== undefined) {
          clearTimeout(guard);
          guard = undefined;
        }
      })
      .catch(cleanup);
  }
}

export function playNotificationChime(): void {
  playNotes(NOTES, 0.14);
}

export function playActionChime(): void {
  playNotes(ACTION_NOTES, 0.18);
}
