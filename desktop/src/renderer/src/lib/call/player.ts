import { base64ToBytes } from "../voice";
import { audioLevels, levelAt } from "./level";

export function audioBlobFromBase64(data: string, format = "wav"): Blob {
  const bytes = base64ToBytes(data);
  const mime = format === "wav" ? "audio/wav" : `audio/${format || "wav"}`;
  return new Blob([bytes as unknown as BlobPart], { type: mime });
}

export class CallAudioPlayer {
  onPlayingChange: ((playing: boolean) => void) | null = null;
  onError: (() => void) | null = null;
  private audio: HTMLAudioElement | null = null;
  private queue: { data: string; format: string }[] = [];
  private currentUrl: string | null = null;
  private finishCurrent: (() => void) | null = null;
  private playing = false;
  private levels: Float32Array | undefined;
  private held = false;
  private playAttempt = 0;
  private generation = 0;

  get isPlaying(): boolean {
    return this.playing;
  }

  /** How loud the voice is right now, from 0 to 1. */
  get level(): number {
    if (!this.audio || this.audio.paused) return 0;
    return this.levels ? levelAt(this.levels, this.audio.currentTime) : 0.5;
  }

  enqueue(data: string, format = "wav"): void {
    if (!data) return;
    this.queue.push({ data, format });
    if (!this.playing && !this.held) void this.pump();
  }

  hold(): void {
    this.held = true;
    this.audio?.pause();
  }

  resume(): void {
    if (!this.held) return;
    this.held = false;
    if (this.audio) this.play(this.audio);
    else if (!this.playing && this.queue.length) void this.pump();
  }

  private play(audio: HTMLAudioElement): void {
    const attempt = ++this.playAttempt;
    void audio.play().catch(() => {
      if (audio !== this.audio || this.held || attempt !== this.playAttempt) return;
      this.onError?.();
      this.finishCurrent?.();
    });
  }

  stop(): void {
    this.held = false;
    this.generation += 1;
    this.queue = [];
    this.stopCurrent();
    const url = this.currentUrl;
    this.currentUrl = null;
    if (url) URL.revokeObjectURL(url);
    if (this.playing) {
      this.playing = false;
      this.onPlayingChange?.(false);
    }
  }

  private stopCurrent(): void {
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // Already released.
      }
    }
    const finish = this.finishCurrent;
    this.finishCurrent = null;
    finish?.();
  }

  private async pump(): Promise<void> {
    const generation = this.generation;
    this.playing = true;
    this.onPlayingChange?.(true);
    while (!this.held && generation === this.generation && this.queue.length > 0) {
      const chunk = this.queue.shift();
      if (!chunk) break;
      let audio: HTMLAudioElement | null = null;
      let url: string | null = null;
      try {
        const blob = audioBlobFromBase64(chunk.data, chunk.format);
        url = URL.createObjectURL(blob);
        const playing = new Audio();
        audio = playing;
        this.levels = undefined;
        void audioLevels(blob).then((channels) => {
          if (this.audio === playing) this.levels = channels?.[0];
        });
        audio.src = url;
        this.audio = audio;
        this.currentUrl = url;
        await new Promise<void>((resolve) => {
          const current = audio;
          if (!current) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          this.finishCurrent = finish;
          current.onended = finish;
          current.onerror = () => {
            if (generation === this.generation) this.onError?.();
            finish();
          };
          this.play(current);
        });
        if (this.audio === audio) this.finishCurrent = null;
      } catch {
        if (generation === this.generation) this.onError?.();
      } finally {
        if (audio) {
          audio.onended = null;
          audio.onerror = null;
          if (this.audio === audio) this.audio = null;
        }
        if (url && this.currentUrl === url) {
          this.currentUrl = null;
          URL.revokeObjectURL(url);
        }
      }
    }
    if (generation === this.generation) {
      this.playing = false;
      this.onPlayingChange?.(false);
    }
  }
}
