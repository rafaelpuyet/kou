import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { NonRealTimeVAD } from "@ricky0123/vad-node";
import type { CallTurn } from "../push/queue.js";
import { log } from "../../logger.js";
import { cleanSpokenText } from "../../llm/messages.js";
import { spokenText } from "../../voice/spoken-text.js";
import { SpeechGate } from "./speech-gate.js";
import { VoiceChannel } from "./channel-state.js";
import { isSilentText } from "../../tools/send-message.js";
import { takeSentences } from "./sentences.js";
import { recordCall } from "./recording.js";
import type { CallLiveClientEvent, CallLiveServerEvent } from "@kou/protocol";
import type { LiveCallIdentity, LiveCallOptions } from "./live-types.js";
import { acceptCallUpgrades } from "./live-upgrade.js";
import { dropWhenSilent } from "../live-socket.js";
import {
  PENDING_MIC_BYTES,
  SAMPLE_RATE,
  SPEECH_THRESHOLD,
  VAD_FRAME_BYTES,
  VAD_FRAME_SAMPLES,
  addClip,
  floatToPcm16,
  loadVad,
  pcmToFloat32,
  transcribeClips,
  waitForVoicePhase,
} from "./live-audio.js";
import type { VadModule } from "./live-audio.js";

/**
 * Open call: the phone sends continuous PCM; the server detects voice, transcribes each
 * utterance and replies in sentences. When the person speaks again, the current reply is
 * aborted and the new one is heard. It is the basis of hands-free; echo cancellation depends on the
 * microphone and earpiece.
 */
export function attachLiveCall(server: Server, opts: LiveCallOptions) {
  let voiceReady = opts.warmVoice === undefined;
  let warming: Promise<void> | undefined;
  const warmVoice = (): Promise<void> => {
    if (warming !== undefined) return warming;
    const task = Promise.resolve()
      .then(() => opts.warmVoice?.())
      .then(() => {
        voiceReady = true;
      })
      .finally(() => {
        if (warming === task) warming = undefined;
      });
    warming = task;
    return task;
  };
  const writes = new Set<Promise<void>>();
  const wss = new WebSocketServer({ noServer: true });

  acceptCallUpgrades(server, wss, opts);

  wss.on("connection", (ws: WebSocket, call: LiveCallIdentity) => {
    dropWhenSilent(ws);
    const releaseVoiceModels = opts.holdVoiceModels?.();
    const send = (event: CallLiveServerEvent): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    };
    voiceReady = opts.warmVoice === undefined;
    send({ type: "ready", listening: false, voiceReady, sampleRate: SAMPLE_RATE, frameMs: (VAD_FRAME_SAMPLES / SAMPLE_RATE) * 1000 });
    log.info("[call] live client connected");
    void warmVoice()
      .then(() => {
        send({ type: "voice-ready" });
        log.info("[call] voice warm");
      })
      .catch((err: unknown) => log.warn(`[call] voice warm failed: ${err instanceof Error ? err.message : String(err)}`));

    const startedAt = Date.now();
    let recording: ReturnType<typeof recordCall> | undefined;
    let recordingFailed = false;
    const captureAudio = (capture: () => void): void => {
      try {
        capture();
      } catch (err) {
        if (!recordingFailed) log.warn(`[call] recording failed: ${String(err)}`);
        recordingFailed = true;
      }
    };
    const dataDir = opts.dataDir;
    if (dataDir !== undefined) captureAudio(() => {
      recording = recordCall(dataDir, call.id, startedAt, call.initiator);
    });
    const turns: CallTurn[] = [];
    let recorded = false;
    let pending = Buffer.alloc(0);
    const gate = new SpeechGate();
    let guard: ReturnType<typeof setTimeout> | undefined;
    let transcribing: { clips: Buffer[]; text: Promise<string | null> } | undefined;
    let continuation: Buffer[] | undefined;
    const dismiss = (): void => {
      clearTimeout(guard);
      if (gate.pending) gate.reset();
      send({ type: "speech-discarded" });
    };
    let speech = false;
    let speechStartedAt = 0;
    let generation = 0;
    let current: AbortController | null = null;
    let vadChain: Promise<void> = Promise.resolve();
    let vadReady = false;
    let callContext = call.context;
    const channel = call.owner ?? new VoiceChannel();
    let pump = (): void => undefined;
    let processor: NonRealTimeVAD["frameProcessor"];
    let Message: VadModule["Message"] | undefined;

    const speakSentence = async (sentence: string, signal: AbortSignal): Promise<void> => {
      if (signal.aborted) return;
      try {
        const audio = await waitForVoicePhase(opts.speak(sentence), signal, voiceReady ? 30_000 : 180_000, "Voice preparation timed out");
        if (!signal.aborted) {
          captureAudio(() => recording?.voice(audio, Date.now()));
          send({ type: "audio", format: "wav", data: Buffer.from(audio).toString("base64") });
        }
      } catch (error) {
        if (!signal.aborted) {
          log.warn(`[call] synthesis failed: ${String(error)}`);
          send({ type: "error", message: "The reply could not be played. It is available as text." });
        }
      }
    };

    const runTurn = async (clips?: Buffer[], opening?: string): Promise<void> => {
      const myGeneration = ++generation;
      current?.abort();
      const ctrl = new AbortController();
      current = ctrl;
      transcribing = clips && { clips, text: transcribeClips(clips, opts.transcribe) };
      let audioChain = Promise.resolve();
      try {
        const text = transcribing === undefined ? (opening ?? "[Call answered. Speak first.]") : await waitForVoicePhase(transcribing.text, ctrl.signal, 35_000 * transcribing.clips.length, "transcription took too long");
        if (clips && gate.pending) await gate.pending;
        if (ctrl.signal.aborted || myGeneration !== generation) return;
        transcribing = undefined;
        if (text === null || text.trim() === "") {
          log.warn("[call] transcript empty");
          send({ type: "error", message: "speech was not understood" });
          return;
        }
        log.info(`[call] transcript ${text.length} chars`);
        const at = Date.now();
        if (clips) {
          send({ type: "transcript", text, at });
          turns.push({ role: "user", text, at });
        }
        const messages: Array<{ id: string; text: string }> = [];
        const deliver = (text: string): void => {
          if (ctrl.signal.aborted) return;
          const clean = cleanSpokenText(text);
          if (clean === "" || isSilentText(clean)) return;
          const id = `${myGeneration}:${messages.length + 1}`;
          const at = Date.now();
          send({ type: "message-start", id, at });
          send({ type: "text", id, delta: clean, at });
          const { sentences, rest } = takeSentences(clean);
          for (const sentence of [...sentences, rest]) {
            const spoken = spokenText(sentence);
            if (spoken !== "") audioChain = audioChain.then(() => speakSentence(spoken, ctrl.signal));
          }
          send({ type: "message", id, text: clean, at });
          messages.push({ id, text: clean });
          turns.push({ role: "assistant", text: clean, at });
        };
        const context = callContext;
        callContext = undefined;
        const finalText = cleanSpokenText(
          await (channel.connected || call.owner ? channel.receive.bind(channel) : opts.turn)(text, {
            channel,
            sessionId: call.id,
            ...(call.chatSessionId !== undefined ? { chatSessionId: call.chatSessionId } : {}),
            context,
            signal: ctrl.signal,
            onTextDelta: () => undefined,
            onMessage: deliver,
            onProgress: (ev) => {
              if (ctrl.signal.aborted) return;
              const at = Date.now();
              send({ type: "tool", tool: ev.tool, detail: ev.detail, at });
              turns.push({ role: "tool", text: "", tool: ev.tool, detail: ev.detail, at });
            },
          }),
        );
        if (myGeneration !== generation || ctrl.signal.aborted) return;
        if (messages.length === 0) deliver(finalText);
        await audioChain;
        if (myGeneration === generation && !ctrl.signal.aborted) {
          send({
            type: "done",
            text: messages.at(-1)?.text ?? "",
            messages,
          });
        }
      } catch (err) {
        if (myGeneration === generation && !ctrl.signal.aborted) {
          log.warn(`[call] turn failed: ${err instanceof Error ? err.message : String(err)}`);
          send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (current === ctrl) {
          current = null;
          transcribing = undefined;
        }
      }
    };

    // An answered invitation opens with Kou speaking first. A call the user starts waits for
    // the user to speak instead of greeting on its own.
    if (call.owner) void runTurn(undefined, "[Call answered. Speak first.]");

    const startSpeech = (): void => {
      clearTimeout(guard);
      // Only audio that has not reached the agent may be replayed.
      continuation = transcribing?.clips;
      speech = true;
      speechStartedAt = Date.now();
      current?.abort();
      generation += 1;
      log.info("[call] speech start");
      send({ type: "speech-start" });
      captureAudio(() => recording?.interrupt(Date.now()));
    };

    const takeSpeech = (pcm: Buffer): Buffer[] => {
      const clips = addClip(continuation ?? [], pcm);
      continuation = undefined;
      speech = false;
      speechStartedAt = 0;
      return clips;
    };

    const endSpeech = (pcm: Buffer): void => {
      if (!speech) return;
      log.info(`[call] speech end (${pcm.length} bytes)`);
      const clips = takeSpeech(pcm);
      send({ type: clips.length > 0 ? "speech-end" : "speech-discarded" });
      if (clips.length > 0) void runTurn(clips);
    };

    /** Hanging up must not lose the last sentence from the call history. */
    const hearLastWords = async (): Promise<void> => {
      let text = transcribing?.text;
      if (speech) {
        const end = processor?.endSegment();
        text = transcribeClips(takeSpeech(end?.audio ? floatToPcm16(end.audio) : Buffer.alloc(0)), opts.transcribe);
      }
      if (text === undefined) return;
      try {
        const said = await waitForVoicePhase(text, new AbortController().signal, 35_000, "transcription took too long");
        if (said) turns.push({ role: "user", text: said, at: Date.now() });
      } catch (err) {
        log.warn(`[call] last words lost: ${String(err)}`);
      }
    };

    const queueFrame = (frame: Buffer): void => {
      if (!processor || Message === undefined) return;
      const samples = pcmToFloat32(frame);
      const currentProcessor = processor;
      const currentMessage = Message;
      vadChain = vadChain.then(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          const result = await currentProcessor.process(samples);
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!speech) {
            const decision = gate.frame((result.probs?.isSpeech ?? 0) >= SPEECH_THRESHOLD);
            if (decision === "pending") {
              send({ type: "speech-pending" });
              // A muted or stalled microphone may stop delivering frames.
              guard = setTimeout(dismiss, 350);
            } else if (decision === "confirmed") startSpeech();
            else if (decision === "discarded") dismiss();
          }
          if (result.msg === currentMessage.SpeechEnd) {
            if (!speech && gate.pending) dismiss();
            endSpeech(result.audio ? floatToPcm16(result.audio) : Buffer.alloc(0));
          }
          if (result.msg === currentMessage.VADMisfire) {
            log.info("[call] vad misfire");
            endSpeech(Buffer.alloc(0));
            if (gate.pending) dismiss();
          }
          if (speech && speechStartedAt > 0 && Date.now() - speechStartedAt > 30000) {
            // A voice segment cannot last forever: if the model does not ...
            const end = currentProcessor.endSegment();
            const pcm = end.audio ? floatToPcm16(end.audio) : Buffer.alloc(0);
            log.info("[call] speech cut at the 30s cap");
            endSpeech(pcm);
          }
        } catch (err) {
          log.warn(`[call] vad failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    };

    pump = (): void => {
      while (pending.length >= VAD_FRAME_BYTES) {
        const frame = Buffer.from(pending.subarray(0, VAD_FRAME_BYTES));
        pending = pending.subarray(VAD_FRAME_BYTES);
        queueFrame(frame);
      }
    };

    void loadVad()
      .then((loaded) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        processor = loaded.vad.frameProcessor;
        if (!processor) throw new Error("the VAD has no processor");
        Message = loaded.Message;
        vadReady = true;
        log.info("[call] silero vad ready");
        send({ type: "listening" });
        pump();
      })
      .catch((err: unknown) => {
        log.error(`[call] silero vad failed: ${err instanceof Error ? err.message : String(err)}`);
        send({ type: "error", message: "the voice detector could not be loaded" });
      });

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        try {
          const event = JSON.parse(data.toString()) as Partial<CallLiveClientEvent>;
          if (event.type === "interrupt") {
            clearTimeout(guard);
            gate.reset();
            processor?.endSegment();
            continuation = transcribing = undefined;
            current?.abort();
            generation += 1;
            speech = false;
            send({ type: "interrupted" });
            captureAudio(() => recording?.interrupt(Date.now()));
          }
        } catch {
          // text that is not JSON does not interrupt the call
        }
        return;
      }
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      captureAudio(() => recording?.mic(bytes, Date.now()));
      pending = Buffer.concat([pending, bytes]);
      if (vadReady) pump();
      else if (pending.length > PENDING_MIC_BYTES) pending = pending.subarray(-PENDING_MIC_BYTES);
    });

    ws.on("close", () => {
      channel.close();
      clearTimeout(guard);
      gate.reset();
      generation += 1;
      const lastWords = transcribing || speech ? hearLastWords().finally(() => releaseVoiceModels?.()) : undefined;
      if (!lastWords) releaseVoiceModels?.();
      opts.onHangUp?.(call.id);
      if (!recorded) {
        recorded = true;
        const endedAt = Date.now();
        const event = { id: call.id, startedAt, endedAt, turns, ...(call.chatSessionId !== undefined ? { chatSessionId: call.chatSessionId } : {}) };
        const persist = (write: Promise<void>): void => {
          const saved = write.catch(error => log.error("[call] failed to persist call", error));
          writes.add(saved);
          void saved.finally(() => writes.delete(saved));
        };
        if (recording === undefined) {
          const save = (): void => {
            if (turns.length > 0 || opts.dataDir !== undefined) opts.onCall?.({ ...event, ...(recordingFailed ? { audio: "incomplete" } : {}) });
          };
          if (lastWords) persist(lastWords.then(save));
          else save();
        } else {
          persist(recording.finish(endedAt, !recordingFailed).finally(() => lastWords).then(() => {
            opts.onCall?.({ ...event, audio: recordingFailed ? "incomplete" : "ready" });
          }, (err: unknown) => {
            log.warn(`[call] could not finish recording: ${String(err)}`);
            opts.onCall?.({ ...event, audio: "incomplete" });
          }));
        }
      }
    });
    ws.on("error", () => {
      channel.close();
      releaseVoiceModels?.();
    });
  });

  return Object.assign(wss, {
    async drain() {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await Promise.all(writes);
    },
  });
}
