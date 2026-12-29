import type { NativeEvent } from "./client.js";

/** What a client has said and the harness has not read yet, one model call after another. */
export class EventQueue {
  private readonly queue: Array<NativeEvent | Error> = [];
  private wake: (() => void) | undefined;
  private block: { reasoning: boolean; id: string } | undefined;
  private closed = false;

  push(event: NativeEvent | Error): void {
    if (!(event instanceof Error) && event.type === "finish") this.block = undefined;
    this.queue.push(event);
    this.wake?.();
  }

  /** Separate messages of one call stay apart. */
  write(reasoning: boolean, id: string, delta: string): void {
    if (delta === "") return;
    const gap = this.block?.reasoning === reasoning && this.block.id !== id ? "\n\n" : "";
    this.block = { reasoning, id };
    this.push({ type: reasoning ? "reasoning" : "text", delta: gap + delta });
  }

  async *read(): AsyncGenerator<NativeEvent> {
    while (!this.closed) {
      const event = this.queue.shift();
      if (event === undefined) {
        await new Promise<void>((resolve) => { this.wake = resolve; });
        continue;
      }
      if (event instanceof Error) throw event;
      yield event;
      if (event.type === "finish") return;
    }
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }
}
