import { CALL_NOTE_NAME, callEnded, type CallCut, type CallEnding } from "./call-mode.js";
import type { VoiceTurn } from "./live.js";

/** What a turn receives, in order and named by who wrote it. */
export type CallInput = { name: string; content: string };

type Speech = { text: string; run: VoiceTurn; done: () => void };

/** One mailbox for the channel. Speech replaces an intervention. Hangup never aborts work. */
export class VoiceChannel {
  initiatorTitle?: string;
  initiatorKind?: "routine" | "notification" | "agent" | "user";
  private current?: Speech;
  private pending?: Speech;
  private wake?: () => void;
  private ctrl?: AbortController;
  private accepted?: () => void;
  callId?: string;
  closed = false;
  private ended = callEnded("hangup");

  get live() { return this.current !== undefined && !this.closed; }
  get connected() { return this.current !== undefined; }
  get ending() { return this.connected && this.closed; }

  waitForAnswer(): Promise<void> {
    return new Promise((resolve) => { this.accepted = resolve; });
  }

  private listen(input: Speech) {
    this.current = input;
    const interrupt = () => {
      if (this.current === input && !this.closed) this.ctrl?.abort();
    };
    input.run.signal.addEventListener("abort", interrupt, { once: true });
    if (input.run.signal.aborted) interrupt();
  }

  receive(text: string, run: VoiceTurn): Promise<string> {
    if (this.closed) return Promise.resolve("");
    return new Promise((resolve) => {
      const input = { text, run, done: () => resolve("") };
      if (!this.current) {
        this.callId = run.sessionId;
        this.listen(input);
        this.accepted?.();
      } else {
        this.pending?.done();
        this.pending = input;
        this.wake?.();
      }
    });
  }

  speak(text: string) {
    if (this.live) this.current?.run.onMessage?.(text);
  }

  progress(event: { tool: string; detail: string }) {
    if (this.live) this.current?.run.onProgress?.(event);
  }

  close(how: CallEnding = "hangup", cut?: CallCut) {
    if (!this.closed) this.ended = callEnded(how, cut);
    this.closed = true;
    if (!this.ctrl) this.current?.done();
    this.wake?.();
  }

  async drive<T>(initial: string, signal: AbortSignal | undefined, waiting: ((on: boolean) => void) | undefined,
    turn: (text: string, signal: AbortSignal, first: boolean, inputs: CallInput[]) => Promise<T>): Promise<T> {
    let inputs: CallInput[] = [{ name: "voice", content: initial }];
    let first = true;
    try {
      for (;;) {
        signal?.throwIfAborted();
        if (this.ending) {
          this.current?.done();
          this.current = undefined;
          inputs.push({ name: CALL_NOTE_NAME, content: this.ended });
        }
        const ctrl = new AbortController();
        this.ctrl = ctrl;
        if (this.current?.run.signal.aborted) ctrl.abort();
        const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
        const last = this.closed;
        try {
          const result = await turn(inputs.map(({ content }) => content).join("\n\n"), combined, first, inputs);
          if (!this.connected || last) return result;
        } catch (error) {
          if (!ctrl.signal.aborted || signal?.aborted) throw error;
        }
        first = false;
        this.current?.done();
        if (!this.pending && !this.closed) {
          waiting?.(true);
          const resume = () => this.wake?.();
          try {
            await new Promise<void>((resolve) => {
              this.wake = resolve;
              signal?.addEventListener("abort", resume, { once: true });
              if (signal?.aborted) resolve();
            });
          } finally {
            signal?.removeEventListener("abort", resume);
            this.wake = undefined;
            waiting?.(false);
          }
        }
        if (this.pending) {
          const input = this.pending;
          this.pending = undefined;
          this.listen(input);
          inputs = [{ name: input.run.note ? CALL_NOTE_NAME : "voice", content: input.text }];
        } else {
          this.current = undefined;
          inputs = [{ name: CALL_NOTE_NAME, content: this.ended }];
        }
      }
    } finally {
      this.current?.done();
      this.pending?.done();
      this.close();
    }
  }
}
