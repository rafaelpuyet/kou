import type { NonRealTimeVAD } from "@ricky0123/vad-node";
import { log } from "../../logger.js";
import {
  PENDING_MIC_BYTES,
  SPEECH_THRESHOLD,
  VAD_FRAME_BYTES,
  floatToPcm16,
  loadVad,
  pcmToFloat32,
} from "./live-audio.js";
import type { VadModule } from "./live-audio.js";
import { SpeechGate } from "./speech-gate.js";

const MAX_SPEECH_MS = 30_000;
/** A muted or stalled microphone may stop delivering frames. */
const PENDING_MS = 350;

interface HearingEvents {
  /** The person may be speaking. */
  pending: () => void;
  start: () => void;
  end: (pcm: Buffer) => void;
  /** It was only a noise. */
  discarded: () => void;
}

const pcmOf = (audio: Float32Array | undefined): Buffer => audio ? floatToPcm16(audio) : Buffer.alloc(0);

/** Finds where each utterance starts and ends in the microphone audio of one call. */
export class Hearing {
  speaking = false;
  private startedAt = 0;
  private readonly gate = new SpeechGate();
  private guard?: ReturnType<typeof setTimeout>;
  private buffered = Buffer.alloc(0);
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private processor: NonRealTimeVAD["frameProcessor"];
  private Message?: VadModule["Message"];

  constructor(private readonly events: HearingEvents) {}

  /** Settles once a tentative start of speech is confirmed or discarded. */
  get verdict(): Promise<void> | undefined {
    return this.gate.pending;
  }

  async load(): Promise<void> {
    const loaded = await loadVad();
    if (!loaded.vad.frameProcessor) throw new Error("the VAD has no processor");
    this.Message = loaded.Message;
    this.processor = loaded.vad.frameProcessor;
    log.info("[call] silero vad ready");
    this.feed(Buffer.alloc(0));
  }

  feed(bytes: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, bytes]);
    if (!this.processor) {
      this.buffered = this.buffered.subarray(-PENDING_MIC_BYTES);
      return;
    }
    while (this.buffered.length >= VAD_FRAME_BYTES) {
      const samples = pcmToFloat32(this.buffered.subarray(0, VAD_FRAME_BYTES));
      this.buffered = this.buffered.subarray(VAD_FRAME_BYTES);
      this.chain = this.chain.then(() => this.frame(samples)).catch((err: unknown) => {
        log.warn(`[call] vad failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /** No more speech is coming: ends the utterance after the audio already received. */
  finish(): void {
    this.feed(Buffer.alloc((VAD_FRAME_BYTES - this.buffered.length % VAD_FRAME_BYTES) % VAD_FRAME_BYTES));
    this.chain = this.chain.then(() => {
      if (this.closed) return;
      const pcm = pcmOf(this.processor?.endSegment().audio);
      if (this.gate.pending) this.dismiss();
      this.end(pcm);
    });
  }

  /** Ends the utterance in progress and returns its audio. */
  cut(): Buffer {
    clearTimeout(this.guard);
    this.gate.reset();
    this.speaking = false;
    return pcmOf(this.processor?.endSegment().audio);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.guard);
    this.gate.reset();
  }

  private readonly dismiss = (): void => {
    clearTimeout(this.guard);
    if (this.gate.pending) this.gate.reset();
    this.events.discarded();
  };

  private end(pcm: Buffer): void {
    if (!this.speaking) return;
    this.speaking = false;
    log.info(`[call] speech end (${pcm.length} bytes)`);
    this.events.end(pcm);
  }

  private async frame(samples: Float32Array): Promise<void> {
    if (this.closed || !this.processor || !this.Message) return;
    const result = await this.processor.process(samples);
    if (this.closed) return;
    if (!this.speaking) {
      const decision = this.gate.frame((result.probs?.isSpeech ?? 0) >= SPEECH_THRESHOLD);
      if (decision === "pending") {
        this.events.pending();
        this.guard = setTimeout(this.dismiss, PENDING_MS);
      } else if (decision === "confirmed") {
        clearTimeout(this.guard);
        this.speaking = true;
        this.startedAt = Date.now();
        log.info("[call] speech start");
        this.events.start();
      } else if (decision === "discarded") this.dismiss();
    }
    if (result.msg === this.Message.SpeechEnd) {
      if (!this.speaking && this.gate.pending) this.dismiss();
      this.end(pcmOf(result.audio));
    }
    if (result.msg === this.Message.VADMisfire) {
      log.info("[call] vad misfire");
      this.end(Buffer.alloc(0));
      if (this.gate.pending) this.dismiss();
    }
    if (this.speaking && Date.now() - this.startedAt > MAX_SPEECH_MS) {
      log.info("[call] speech cut at the 30s cap");
      this.end(pcmOf(this.processor.endSegment().audio));
    }
  }
}
