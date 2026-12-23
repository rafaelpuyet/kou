import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** Long texts take longer, also on a busy computer. */
export function synthesisLimit(base: number, text: string): number {
  return base + text.length * 100;
}

/** Private line protocol: load once, then acknowledge each completed WAV in order. */
export class PhononProcess {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private reply?: (line: string) => void;
  closed = false;
  readonly ready: Promise<void>;
  private tail: Promise<void>;

  constructor(binary: string, args: string[]) {
    this.child = spawn(binary, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.ready = this.expect("ready", 30_000);
    this.tail = this.ready;
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => this.reply?.(line));
    lines.on("close", () => this.close());
    lines.on("error", () => this.close());
    this.child.once("error", () => this.close());
    this.child.once("exit", () => this.close());
    this.child.stdin.on("error", () => this.close());
  }

  private expect(expected: string, timeout: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Voice process closed"));
      const timer = setTimeout(() => {
        this.reply = undefined;
        this.close();
        reject(new Error(`Voice process gave no answer in ${timeout} ms`));
      }, timeout);
      this.reply = (line) => {
        clearTimeout(timer);
        this.reply = undefined;
        if (line === expected) resolve();
        else {
          this.close();
          reject(new Error("Voice process stopped"));
        }
      };
    });
  }

  synthesize(text: string, output: string): Promise<void> {
    const task = this.tail.then(async () => {
      if (this.closed) throw new Error("Voice process closed");
      const done = this.expect("done", synthesisLimit(15_000, text));
      this.child.stdin.write(JSON.stringify([text, output]) + "\n");
      await done;
    });
    this.tail = task.catch(() => undefined);
    return task;
  }

  /** Finishes what was already asked for and closes. */
  retire(): void {
    void this.tail.catch(() => undefined).then(() => this.close());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.reply?.("");
    this.child.stdin.destroy();
    if (this.child.exitCode === null) this.child.kill();
  }
}
