import type { Channel, Incoming, Outgoing, ProgressEvent } from "../channel.js";

/** The call channel forwards validated text to the voice stream and keeps it out of the chat thread. */
export class CallChannel implements Channel {
  readonly name = "call";
  private last = "";
  private onMessage: ((text: string) => void) | undefined;
  private onProgress: ((ev: ProgressEvent) => void) | undefined;

  /** A new call starts empty: an answer from the previous call must never be reused. */
  begin(): void {
    this.last = "";
    this.onMessage = undefined;
    this.onProgress = undefined;
  }

  /** The live route listens here to start the voice as soon as `send_message` arrives. */
  listenToMessages(handler: ((text: string) => void) | undefined): void {
    this.onMessage = handler;
  }

  /** The call shows tools like the chat; the stream decides how. */
  listenToProgress(handler: ((ev: ProgressEvent) => void) | undefined): void {
    this.onProgress = handler;
  }

  send(out: Outgoing): Promise<void> {
    if (out.notice !== true && out.text !== "") {
      this.last = this.last === "" ? out.text : `${this.last}\n${out.text}`;
      this.onMessage?.(out.text);
    }
    return Promise.resolve();
  }

  receive(_handler: (incoming: Incoming) => Promise<void>): void {
    // A call starts from `/call`; there are no incoming messages on this channel.
  }

  progress(_user: string, ev: ProgressEvent): void {
    this.onProgress?.(ev);
  }

  /** Text delivered in the call, in the order it was said. */
  get text(): string {
    return this.last;
  }
}
