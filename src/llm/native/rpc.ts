// One running client and its line-by-line JSON-RPC conversation.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { nativeError, type NativeClientId, type NativeFailure } from "./client.js";
import { stopProgram } from "./process.js";

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface RpcOptions {
  client: NativeClientId;
  /** How the program is called in an error. */
  label: string;
  /** Fields every message carries. */
  envelope?: Record<string, string>;
  /** Error codes with a meaning of their own. */
  codes?: Record<number, NativeFailure>;
  /** The failure an error describes in its own words, when it does. */
  failureOf?: (error: { code?: number; data?: unknown }) => Error | undefined;
  onMessage: (message: RpcMessage) => void;
  onEnd: (error: Error) => void;
}

export class ProgramRpc {
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: unknown) => void }>();
  private next = 0;
  private ended = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly options: RpcOptions) {
    child.on("error", () => this.end("missing", "could not start"));
    child.on("close", () => this.end("failed", "stopped before finishing"));
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => this.receive(line));
  }

  private failure(kind: NativeFailure, what: string): Error {
    return nativeError(this.options.client, kind, `${this.options.label} ${what}.`);
  }

  private receive(line: string): void {
    if (this.ended) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (message.method !== undefined) {
      this.options.onMessage(message);
      return;
    }
    const waiting = this.pending.get(Number(message.id));
    this.pending.delete(Number(message.id));
    if (message.error === undefined) {
      waiting?.resolve(message.result ?? {});
      return;
    }
    const { code } = message.error;
    waiting?.reject(this.options.failureOf?.(message.error) ?? this.failure(this.options.codes?.[code ?? 0] ?? "failed", `rejected the request (${code ?? "unknown"})`));
  }

  private end(kind: NativeFailure, what: string): void {
    if (this.ended) return;
    this.ended = true;
    const error = this.failure(kind, what);
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.options.onEnd(error);
  }

  send(message: Record<string, unknown>): void {
    if (!this.ended) this.child.stdin.write(`${JSON.stringify({ ...this.options.envelope, ...message })}\n`);
  }

  call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      if (this.ended) {
        reject(this.failure("failed", "is closed"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  close(): void {
    this.end("failed", "was closed");
    stopProgram(this.child);
  }
}
