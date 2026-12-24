import { log } from "../../logger.js";
import { waitForVoicePhase } from "./live-audio.js";

/** The end of a sentence reaches the person a little after it is sent. */
const PLAYBACK_MARGIN_MS = 300;

interface Sentence {
  text: string;
  audio?: Uint8Array;
  endsAt?: number;
}

interface ReplyVoice {
  speak: (text: string) => Promise<Uint8Array>;
  /** Longest wait for one sentence; the first one may have to download the voice. */
  limit: () => number;
  play: (audio: Uint8Array) => void;
  failed: () => void;
}

function wavMs(audio: Uint8Array): number {
  if (audio.length < 44) return 0;
  const bytesPerSecond = new DataView(audio.buffer, audio.byteOffset, audio.length).getUint32(28, true);
  return bytesPerSecond === 0 ? 0 : (audio.length - 44) / bytesPerSecond * 1000;
}

/** Says a reply sentence by sentence and knows which ones the person has heard, so a noise only
 *  pauses it. */
export class SpokenReply {
  private waiting: Sentence[] = [];
  private sent: Sentence[] = [];
  private paused = false;
  /** Nobody is connected: replies pile up instead of playing. */
  private held = false;
  private running = false;
  private cut = new AbortController();
  private settled: Array<() => void> = [];

  constructor(private readonly voice: ReplyVoice) {}

  say(text: string): void {
    this.waiting.push({ text });
    void this.run();
  }

  /** Resolves when everything said so far was sent or dropped. */
  finished(): Promise<void> {
    if (this.waiting.length === 0 && !this.running) return Promise.resolve();
    return new Promise((resolve) => this.settled.push(resolve));
  }

  /** Stops talking; what the person had not heard yet waits for `resume`. */
  pause(at = Date.now()): void {
    this.paused = true;
    this.waiting.unshift(...this.sent.filter((sentence) => sentence.endsAt! + PLAYBACK_MARGIN_MS > at));
    this.sent = [];
  }

  hold(at: number): void {
    this.pause(at);
    this.paused = false;
    this.held = true;
  }

  release(): void {
    this.held = false;
    void this.run();
  }

  /** Whether there was something left to say. */
  resume(): boolean {
    const left = this.waiting.length > 0;
    this.paused = false;
    void this.run();
    return left;
  }

  /** What the person has not heard, once held. */
  unheard(): string {
    return this.waiting.map(({ text }) => text).join(" ");
  }

  /** Gives the reply up. */
  drop(): void {
    this.waiting = [];
    this.sent = [];
    this.paused = false;
    this.cut.abort();
    this.cut = new AbortController();
    if (!this.running) this.settle();
  }

  private settle(): void {
    for (const resolve of this.settled.splice(0)) resolve();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (!this.paused && !this.held && this.waiting.length > 0) {
      const sentence = this.waiting[0]!;
      const { signal } = this.cut;
      try {
        sentence.audio ??= await waitForVoicePhase(this.voice.speak(sentence.text), signal, this.voice.limit(), "Voice preparation timed out");
      } catch (error) {
        if (signal.aborted) continue;
        log.warn(`[call] synthesis failed, ${sentence.text.length} chars: ${String(error)}`);
        this.waiting.splice(this.waiting.indexOf(sentence), 1);
        this.voice.failed();
        continue;
      }
      if (signal.aborted || this.paused || this.held || this.waiting[0] !== sentence) continue;
      this.waiting.shift();
      const now = Date.now();
      sentence.endsAt = Math.max(now, this.sent.at(-1)?.endsAt ?? 0) + wavMs(sentence.audio);
      this.sent = [...this.sent.filter((item) => item.endsAt! + PLAYBACK_MARGIN_MS > now), sentence];
      this.voice.play(sentence.audio);
    }
    this.running = false;
    if (this.waiting.length === 0) this.settle();
  }
}
