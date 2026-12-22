/** Confirm three positive 32 ms frames within five before aborting a turn. */
export class SpeechGate {
  private window: boolean[] = [];
  private age = 0;
  private release?: () => void;
  private decision?: Promise<void>;

  frame(positive: boolean): "pending" | "confirmed" | "discarded" | undefined {
    this.window.push(positive);
    if (this.window.length > 5) this.window.shift();
    if (positive && this.window.filter(Boolean).length >= 3) {
      this.reset();
      return "confirmed";
    }
    if (!this.decision && positive) {
      this.age = 1;
      this.decision = new Promise<void>((resolve) => { this.release = resolve; });
      return "pending";
    }
    if (this.decision && ++this.age === 5) {
      this.resolve();
      return "discarded";
    }
    return undefined;
  }

  /** A transcript finishing during a tentative interruption waits for the verdict. */
  get pending(): Promise<void> | undefined {
    return this.decision;
  }

  private resolve(): void {
    this.release?.();
    this.release = undefined;
    this.decision = undefined;
  }

  reset(): void {
    this.resolve();
    this.window = [];
  }
}
