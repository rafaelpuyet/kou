import type { VoiceTurn } from "./live.js";

const DISCONNECTED = "[Voice channel closed. Continue from the latest results and finish any agreed work. " +
  "Close with send_message on the original channel if available. Use [SILENT] when nothing needs delivery. " +
  "Do not repeat what was already spoken. Follow your normal reporting and handoff rules.]";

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

  close() {
    this.closed = true;
    if (!this.ctrl) this.current?.done();
    this.wake?.();
  }

  async drive<T>(initial: string, signal: AbortSignal | undefined, waiting: ((on: boolean) => void) | undefined,
    turn: (text: string, signal: AbortSignal, first: boolean) => Promise<T>): Promise<T> {
    let text = initial;
    let first = true;
    try {
      for (;;) {
        signal?.throwIfAborted();
        if (this.ending) {
          this.current?.done();
          this.current = undefined;
          text += `\n${DISCONNECTED}`;
        }
        const ctrl = new AbortController();
        this.ctrl = ctrl;
        if (this.current?.run.signal.aborted) ctrl.abort();
        const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
        const last = this.closed;
        try {
          const result = await turn(text, combined, first);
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
          text = input.text;
        } else {
          this.current = undefined;
          text = DISCONNECTED;
        }
      }
    } finally {
      this.current?.done();
      this.pending?.done();
      this.close();
    }
  }
}
