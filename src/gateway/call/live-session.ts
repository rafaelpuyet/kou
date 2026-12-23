import type { CallLiveClientEvent, CallLiveServerEvent } from "@kou/protocol";
import { cleanSpokenText } from "../../llm/messages.js";
import { log } from "../../logger.js";
import { isSilentText } from "../../tools/send-message.js";
import { spokenText } from "../../voice/spoken-text.js";
import type { CallTurn } from "../push/queue.js";
import { workerCallOpening } from "./call-mode.js";
import { VoiceChannel } from "./channel-state.js";
import { addClip, transcribeClips, waitForVoicePhase } from "./live-audio.js";
import { Hearing } from "./live-hearing.js";
import { SpokenReply } from "./live-reply.js";
import type { LiveCallIdentity, LiveCallOptions, LiveCallRecord } from "./live-types.js";
import { recordCall } from "./recording.js";
import { takeSentences } from "./sentences.js";

const reasonOf = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** One open call: hears the person, runs their turns and speaks the replies. */
export class LiveCall {
  private readonly startedAt = Date.now();
  private readonly turns: CallTurn[] = [];
  private readonly channel: VoiceChannel;
  private readonly hearing: Hearing;
  private readonly reply: SpokenReply;
  private recording?: ReturnType<typeof recordCall>;
  private recordingFailed = false;
  /** Newer speech replaces the transcript in progress. */
  private heard = 0;
  private turnCount = 0;
  private transcribing?: { clips: Buffer[]; text: Promise<string | null> };
  private continuation?: Buffer[];
  private current?: AbortController;
  private ended = false;

  constructor(
    private readonly call: LiveCallIdentity,
    private readonly opts: LiveCallOptions,
    private readonly send: (event: CallLiveServerEvent) => void,
    voiceLimit: () => number,
  ) {
    this.channel = call.owner ?? new VoiceChannel();
    const { dataDir } = opts;
    if (dataDir !== undefined) this.record(() => {
      this.recording = recordCall(dataDir, call.id, this.startedAt, call.initiator);
    });
    this.reply = new SpokenReply({
      speak: opts.speak,
      limit: voiceLimit,
      play: (audio) => {
        this.record(() => this.recording?.voice(audio, Date.now()));
        this.send({ type: "audio", format: "wav", data: Buffer.from(audio).toString("base64") });
      },
      failed: () => this.send({ type: "error", message: "The reply could not be played. It is available as text." }),
    });
    this.hearing = new Hearing({
      pending: () => this.send({ type: "speech-pending" }),
      start: () => this.speechStarted(),
      end: (pcm) => this.speechEnded(pcm),
      discarded: () => this.send({ type: "speech-discarded" }),
    });
    // An answered invitation opens with Kou speaking first. A call the user starts waits for
    // the user to speak instead of greeting on its own.
    if (call.owner) void this.respond("[Call answered. Speak first.]", true);
    else if (call.context) void this.respond(workerCallOpening(call.context), true);
    void this.hearing.load().then(() => {
      if (!this.ended) this.send({ type: "listening" });
    }, (err: unknown) => {
      log.error(`[call] silero vad failed: ${reasonOf(err)}`);
      this.send({ type: "error", message: "the voice detector could not be loaded" });
    });
  }

  private record(capture: () => void): void {
    try {
      capture();
    } catch (err) {
      if (!this.recordingFailed) log.warn(`[call] recording failed: ${String(err)}`);
      this.recordingFailed = true;
    }
  }

  audio(bytes: Buffer): void {
    this.record(() => this.recording?.mic(bytes, Date.now()));
    this.hearing.feed(bytes);
  }

  receive(event: Partial<CallLiveClientEvent>): void {
    if (event.type !== "interrupt") return;
    this.hearing.cut();
    this.heard += 1;
    this.continuation = this.transcribing = undefined;
    this.silence();
    this.send({ type: "interrupted" });
    this.record(() => this.recording?.interrupt(Date.now()));
  }

  /** Stops the turn and gives its reply up. */
  private silence(): void {
    this.current?.abort();
    this.current = undefined;
    this.reply.drop();
  }

  private speechStarted(): void {
    // Only audio that has not reached the agent may be replayed.
    this.continuation = this.transcribing?.clips;
    this.heard += 1;
    this.reply.pause();
    this.send({ type: "speech-start" });
    this.record(() => this.recording?.interrupt(Date.now()));
  }

  private takeSpeech(pcm: Buffer): Buffer[] {
    const clips = addClip(this.continuation ?? [], pcm);
    this.continuation = undefined;
    return clips;
  }

  private speechEnded(pcm: Buffer): void {
    const clips = this.takeSpeech(pcm);
    if (clips.length === 0) {
      this.notSpeech("too short");
      this.send({ type: "speech-discarded" });
      return;
    }
    this.send({ type: "speech-end" });
    void this.understand(clips);
  }

  /** A noise, not a request: the reply it paused goes on. */
  private notSpeech(reason: string): boolean {
    this.transcribing = undefined;
    const resumed = this.reply.resume() || this.current !== undefined;
    log.info(`[call] speech ignored (${reason})${resumed ? "; the reply goes on" : ""}`);
    return resumed;
  }

  private async understand(clips: Buffer[]): Promise<void> {
    const mine = ++this.heard;
    const transcribing = { clips, text: transcribeClips(clips, this.opts.transcribe) };
    this.transcribing = transcribing;
    let text: string | null = null;
    let failure = "speech was not understood";
    try {
      text = await waitForVoicePhase(transcribing.text, new AbortController().signal, 35_000 * clips.length, "transcription took too long");
      await this.hearing.verdict;
    } catch (err) {
      failure = reasonOf(err);
      log.warn(`[call] transcription failed: ${failure}`);
    }
    if (this.ended || mine !== this.heard) return;
    const said = text?.trim() ?? "";
    if (said === "") {
      if (this.notSpeech("no words")) this.send({ type: "speech-discarded" });
      else this.send({ type: "error", message: failure });
      return;
    }
    log.info(`[call] transcript ${said.length} chars`);
    this.transcribing = undefined;
    const at = Date.now();
    this.send({ type: "transcript", text: said, at });
    this.turns.push({ role: "user", text: said, at });
    await this.respond(said);
  }

  private async respond(text: string, note = false): Promise<void> {
    this.silence();
    const ctrl = new AbortController();
    this.current = ctrl;
    const number = ++this.turnCount;
    const messages: Array<{ id: string; text: string }> = [];
    const deliver = (reply: string): void => {
      if (ctrl.signal.aborted) return;
      const clean = cleanSpokenText(reply);
      if (clean === "" || isSilentText(clean)) return;
      const id = `${number}:${messages.length + 1}`;
      const at = Date.now();
      this.send({ type: "message-start", id, at });
      this.send({ type: "text", id, delta: clean, at });
      const { sentences, rest } = takeSentences(clean);
      for (const sentence of [...sentences, rest]) {
        const spoken = spokenText(sentence);
        if (spoken !== "") this.reply.say(spoken);
      }
      this.send({ type: "message", id, text: clean, at });
      messages.push({ id, text: clean });
      this.turns.push({ role: "assistant", text: clean, at });
    };
    const joined = this.channel.connected || this.call.owner !== undefined;
    try {
      const finalText = await (joined ? this.channel.receive.bind(this.channel) : this.opts.turn)(text, {
        channel: this.channel,
        sessionId: this.call.id,
        ...(this.call.chatSessionId !== undefined ? { chatSessionId: this.call.chatSessionId } : {}),
        ...(note ? { note: true } : {}),
        signal: ctrl.signal,
        onTextDelta: () => undefined,
        onMessage: deliver,
        onProgress: ({ tool, detail }) => {
          if (ctrl.signal.aborted) return;
          const at = Date.now();
          this.send({ type: "tool", tool, detail, at });
          this.turns.push({ role: "tool", text: "", tool, detail, at });
        },
      });
      if (ctrl.signal.aborted) return;
      if (messages.length === 0) deliver(finalText);
      await this.reply.finished();
      if (!ctrl.signal.aborted) this.send({ type: "done", text: messages.at(-1)?.text ?? "", messages });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      log.warn(`[call] turn failed: ${reasonOf(err)}`);
      this.send({ type: "error", message: reasonOf(err) });
    } finally {
      if (this.current === ctrl) this.current = undefined;
    }
  }

  /** Hanging up must not lose the last sentence from the call history. */
  private async hearLastWords(): Promise<void> {
    const text = this.hearing.speaking
      ? transcribeClips(this.takeSpeech(this.hearing.cut()), this.opts.transcribe)
      : this.transcribing?.text;
    if (text === undefined) return;
    try {
      const said = await waitForVoicePhase(text, new AbortController().signal, 35_000, "transcription took too long");
      if (said) this.turns.push({ role: "user", text: said, at: Date.now() });
    } catch (err) {
      log.warn(`[call] last words lost: ${String(err)}`);
    }
  }

  /** Closes the call; resolves once it is saved. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.channel.close();
    const lastWords = this.hearLastWords();
    this.hearing.close();
    const endedAt = Date.now();
    const { recording, turns } = this;
    let audio: LiveCallRecord["audio"];
    if (recording !== undefined) {
      try {
        await recording.finish(endedAt, !this.recordingFailed);
        audio = this.recordingFailed ? "incomplete" : "ready";
      } catch (err) {
        log.warn(`[call] could not finish recording: ${String(err)}`);
        audio = "incomplete";
      }
    } else if (this.recordingFailed) audio = "incomplete";
    await lastWords;
    if (turns.length === 0 && this.opts.dataDir === undefined) return;
    this.opts.onCall?.({
      id: this.call.id,
      startedAt: this.startedAt,
      endedAt,
      turns,
      ...(audio !== undefined ? { audio } : {}),
      ...(this.call.chatSessionId !== undefined ? { chatSessionId: this.call.chatSessionId } : {}),
    });
  }
}
