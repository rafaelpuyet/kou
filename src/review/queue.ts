// Background review queue: one review at a time with coalescing per session.
export class ReviewQueue {
  private running = false;
  private pending = new Map<string, () => Promise<void>>();
  private queue: Promise<void> = Promise.resolve();

  enqueue(task: () => Promise<void>, key = ""): void {
    if (this.running) {
      this.pending.set(key, task);
      return;
    }
    this.running = true;
    this.queue = this.run(task);
  }

  private async run(task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch {
      // Best-effort: failures in background reviews must not throw
    }
    this.running = false;
    const next = this.pending.entries().next();
    if (!next.done) {
      const [key, taskNext] = next.value;
      this.pending.delete(key);
      this.running = true;
      this.queue = this.run(taskNext);
    }
  }

  async drain(): Promise<void> {
    while (this.running || this.pending.size > 0) {
      await this.queue;
    }
  }
}
