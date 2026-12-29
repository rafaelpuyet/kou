// One running client and its line-by-line JSON-RPC conversation.
import { mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { processEnv } from "../../env.js";
import { childEnv } from "../../tools/context/context-env.js";
import { nativeError, type NativeFailure } from "./client.js";
import { startProgram, stopProgram } from "./process.js";

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

export const failure = (kind: NativeFailure, message: string): Error => nativeError("chatgpt", kind, message);

/** What the person has in their own configuration for coding stays out of these runs. */
const OVERRIDES: Record<string, string> = {
  web_search: '"disabled"',
  "history.persistence": '"none"',
  notify: "[]",
  mcp_servers: "{}",
  project_doc_max_bytes: "0",
  // The harness summarizes the conversation, never the client.
  model_auto_compact_token_limit: "9000000000",
  ...Object.fromEntries([
    "apps", "browser_use", "computer_use", "goals", "hooks", "image_generation", "multi_agent", "plugins",
    "shell_snapshot", "shell_tool", "sleep_tool", "tool_suggest", "unbounded_connection_retries", "view_image",
  ].map((name) => [`features.${name}`, "false"])),
};

function environment(home: string | undefined): Record<string, string> {
  const env = processEnv();
  const kept = ["CODEX_HOME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
  return childEnv({ ...Object.fromEntries(kept.map((name) => [name, env[name]])), ...(home === undefined ? {} : { CODEX_HOME: home }) });
}

export class ChatgptRpc {
  private readonly child;
  private readonly cwd = mkdtempSync(join(tmpdir(), "kou-client-"));
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: unknown) => void }>();
  private next = 0;
  private ended = false;

  constructor(
    program: string,
    options: { home?: string | undefined; overrides?: Record<string, string> | undefined },
    private readonly onMessage: (message: RpcMessage) => void,
    private readonly onEnd: (error: Error) => void,
  ) {
    const settings = Object.entries({ ...OVERRIDES, ...options.overrides }).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
    this.child = startProgram(program, ["app-server", ...settings], { env: environment(options.home), cwd: this.cwd });
    this.child.on("error", () => this.end("missing", "ChatGPT's client could not start."));
    this.child.on("close", () => {
      this.end("failed", "ChatGPT's client stopped before finishing.");
      rm(this.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => undefined);
    });
    this.child.stdin.on("error", () => undefined);
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on("line", (line) => this.receive(line));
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
      this.onMessage(message);
      return;
    }
    const waiting = this.pending.get(Number(message.id));
    this.pending.delete(Number(message.id));
    if (message.error !== undefined) waiting?.reject(failure("failed", `ChatGPT's client rejected the request (${message.error.code ?? "unknown"}).`));
    else waiting?.resolve(message.result ?? {});
  }

  private end(kind: NativeFailure, text: string): void {
    if (this.ended) return;
    this.ended = true;
    const error = failure(kind, text);
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.onEnd(error);
  }

  send(message: Record<string, unknown>): void {
    if (!this.ended) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      if (this.ended) {
        reject(failure("failed", "ChatGPT's client is closed."));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  /** Returns the version the client reports. */
  async open(): Promise<string> {
    const { userAgent } = await this.call("initialize", {
      clientInfo: { name: "kou", title: "Kou", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.send({ method: "initialized" });
    return /\/(\d+\.\d+\.\d+)/.exec(String(userAgent))?.[1] ?? "";
  }

  close(): void {
    this.end("failed", "ChatGPT's client was closed.");
    stopProgram(this.child);
  }
}
