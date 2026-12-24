import { pcm16FromFloat, VOICE_SAMPLE_RATE } from "../voice";

export interface MicrophoneHandlers {
  onFrame: (bytes: Uint8Array) => void;
  onLevel: (level: number) => void;
  /** Everything said before muting has been delivered. */
  onMuted: () => void;
}

export class CallMicrophone {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sink: GainNode | null = null;
  private handlers: MicrophoneHandlers | null = null;
  private muted = false;
  /** The buffer being filled when the person mutes still holds the end of their last word. */
  private tail = false;

  setMuted(muted: boolean): void {
    this.tail = muted && !this.muted && this.processor !== null;
    this.muted = muted;
  }

  async start(deviceId: string | null, handlers: MicrophoneHandlers): Promise<void> {
    this.handlers = handlers;
    const audio: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    this.stream = stream;
    // At the call rate the browser resamples with its anti-alias filter.
    const context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE });
    this.context = context;
    void context.resume().catch(() => undefined);
    const source = context.createMediaStreamSource(stream);
    this.source = source;
    const processor = context.createScriptProcessor(1024, 1, 1);
    this.processor = processor;
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let index = 0; index < input.length; index += 1) {
        const value = input[index] ?? 0;
        sum += value * value;
      }
      const level = Math.min(1, Math.sqrt(sum / Math.max(1, input.length)) * 4);
      const muted = this.muted;
      this.handlers?.onLevel(muted ? 0 : level);
      // Silence instead of nothing: without it the server never hears the sentence end.
      if (muted && !this.tail) input.fill(0);
      const pcm = pcm16FromFloat(input, context.sampleRate);
      this.handlers?.onFrame(new Uint8Array(pcm.buffer));
      if (this.tail) {
        this.tail = false;
        this.handlers?.onMuted();
      }
    };
    source.connect(processor);
    // A zero-gain sink keeps ScriptProcessorNode running without audible feedback.
    const sink = context.createGain();
    sink.gain.value = 0;
    this.sink = sink;
    processor.connect(sink);
    sink.connect(context.destination);
  }

  stop(): void {
    const processor = this.processor;
    if (processor) processor.onaudioprocess = null;
    try {
      processor?.disconnect();
      this.source?.disconnect();
      this.sink?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.processor = null;
    this.source = null;
    this.sink = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    const context = this.context;
    this.context = null;
    if (context) void context.close().catch(() => undefined);
    this.handlers = null;
  }
}
