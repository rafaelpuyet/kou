import { VOICE_SAMPLE_RATE, concatInt16, encodeWav, resampleTo16k } from "./wav";
import { peaksFromPcm, type RecordingResult } from "./peaks";

/** What was just said takes up to 258 ms to come out of the audio graph in 4096-sample blocks. */
const DELIVERY_MS = 300;
/** A model mishears the last words when the audio ends right after them. */
const END_SILENCE_SECONDS = 0.5;

export interface RecorderOptions {
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

export class VoiceRecorder {
  private readonly constraints: MediaTrackConstraints;
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private levelBuffer: Float32Array<ArrayBuffer> | null = null;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private chunks: Int16Array[] = [];
  private samples = 0;
  private paused = false;
  private closesAt = Number.POSITIVE_INFINITY;
  private levelCallback: ((level: number) => void) | null = null;

  constructor(options: RecorderOptions = {}) {
    this.constraints = {
      channelCount: 1,
      echoCancellation: options.echoCancellation ?? true,
      noiseSuppression: options.noiseSuppression ?? true,
      ...(options.autoGainControl === undefined
        ? {}
        : { autoGainControl: options.autoGainControl }),
    };
  }

  async start(
    onLevel?: (level: number) => void,
    onPcm?: (samples: Int16Array) => void,
  ): Promise<void> {
    this.levelCallback = onLevel ?? null;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: this.constraints });
    try {
      // Let the browser resample the microphone stream to 16 kHz with its anti-alias filter.
      this.context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
    } catch {
      this.context = new AudioContext();
    }
    this.source = this.context.createMediaStreamSource(this.stream);
    this.processor = this.context.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (event) => {
      if (performance.now() > this.closesAt) return;
      const input = event.inputBuffer.getChannelData(0);
      const converted = resampleTo16k(new Float32Array(input), this.context?.sampleRate ?? 48000);
      this.chunks.push(converted);
      this.samples += converted.length;
      onPcm?.(converted);
    };
    this.source.connect(this.processor);
    this.processor.connect(this.context.destination);
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.4;
    this.source.connect(this.analyser);
    this.levelBuffer = new Float32Array(this.analyser.fftSize);
    this.levelTimer = setInterval(() => {
      if (this.paused || !this.analyser || !this.levelBuffer) return;
      this.analyser.getFloatTimeDomainData(this.levelBuffer);
      let sum = 0;
      for (let index = 0; index < this.levelBuffer.length; index += 1) {
        const value = this.levelBuffer[index] ?? 0;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / this.levelBuffer.length);
      this.levelCallback?.(Math.min(1, (rms * 4.2) ** 0.72));
    }, 45);
  }

  /** Takes back an interrupted recording, paused and with the microphone closed; `start` continues it. */
  restore(chunks: Int16Array[]): void {
    this.chunks = chunks;
    this.samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
    this.paused = true;
    this.closesAt = 0;
  }

  get isOpen(): boolean {
    return this.stream !== null;
  }

  setPaused(paused: boolean): void {
    if (paused !== this.paused) this.closesAt = paused ? performance.now() + DELIVERY_MS : Number.POSITIVE_INFINITY;
    this.paused = paused;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get seconds(): number {
    return this.samples / VOICE_SAMPLE_RATE;
  }

  get liveLevel(): number {
    return 0;
  }

  async stop(): Promise<RecordingResult> {
    this.setPaused(true);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, this.closesAt - performance.now())));
    const pcm = concatInt16(this.chunks);
    const peaks = peaksFromPcm(pcm);
    this.release();
    return {
      bytes: encodeWav(concatInt16([pcm, new Int16Array(END_SILENCE_SECONDS * VOICE_SAMPLE_RATE)])),
      seconds: Math.max(1, Math.round(pcm.length / VOICE_SAMPLE_RATE)),
      mime: "audio/wav",
      peaks,
    };
  }

  cancel(): void {
    this.chunks = [];
    this.samples = 0;
    this.release();
  }

  release(): void {
    if (this.levelTimer) {
      clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    try {
      this.processor?.disconnect();
      this.source?.disconnect();
      this.analyser?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.processor = null;
    this.source = null;
    this.analyser = null;
    this.levelBuffer = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    if (this.context) void this.context.close().catch(() => undefined);
    this.context = null;
    this.levelCallback = null;
  }
}
