// The contract between the harness and an official client that keeps its own agent loop.
// The client asks for a tool and waits; the harness runs it with its own rules and answers.
import { randomUUID } from "node:crypto";
import type { PlanLimits } from "@kou/protocol";
import { APICallError, type LanguageModelV4CallOptions, type LanguageModelV4FinishReason, type LanguageModelV4FunctionTool, type LanguageModelV4Prompt, type LanguageModelV4ToolResultOutput, type LanguageModelV4Usage } from "@ai-sdk/provider";

export type NativeClientId = "claude" | "chatgpt" | "antigravity" | "grok";

export type NativeEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-call"; id: string; name: string; input: string }
  /** Closes one model call. After `tool-calls` the client is waiting for `answer`. */
  | { type: "finish"; reason: LanguageModelV4FinishReason["unified"]; usage?: LanguageModelV4Usage };

export interface NativeRequest {
  model: string;
  system: string;
  /** Neutral history, without the system message. */
  messages: LanguageModelV4Prompt;
  tools: LanguageModelV4FunctionTool[];
  reasoning?: LanguageModelV4CallOptions["reasoning"];
}

export interface NativeToolResult {
  id: string;
  output: LanguageModelV4ToolResultOutput;
}

/** One live run of the client. */
export interface NativeSession {
  /** Events of the current model call, up to and including its `finish`. Throws `nativeError`. */
  read(): AsyncIterable<NativeEvent>;
  /** Hands over every result of the last `tool-calls`; the client goes on to its next model call. */
  answer(results: NativeToolResult[]): void;
  /** Goes on with the same conversation in a later turn, handing over first what the last calls still waited for. False when it cannot. */
  resume?(messages: LanguageModelV4Prompt, results: NativeToolResult[]): boolean;
  /** Stops the answer under way but keeps the conversation for `resume`. False when it cannot. */
  interrupt?(): boolean;
  /** Ends the client now, waiting or not, and removes what it left on disk. Safe to repeat. */
  close(): void;
}

export interface NativeModel {
  id: string;
  context?: number;
  images?: boolean;
  reasoningLevels?: string[];
}

export interface NativeStatus {
  installed: boolean;
  /** The person signed in with a plan in the official client. */
  signedIn: boolean;
  version?: string;
}

export type NativeLimits = Required<Pick<PlanLimits, "windows">> & Pick<PlanLimits, "plan">;

export interface NativeClient {
  id: NativeClientId;
  label: string;
  start(request: NativeRequest): NativeSession;
  /** Asks the client itself: its credential files are never opened. */
  status(): Promise<NativeStatus>;
  models(): Promise<NativeModel[]>;
  /** How much of the plan is spent. No model is called. */
  limits(): Promise<NativeLimits>;
}

export type NativeFailure = "missing" | "signed-out" | "limit" | "not-allowed" | "overloaded" | "failed";

const STATUS: Record<NativeFailure, number> = { missing: 424, "signed-out": 401, limit: 402, "not-allowed": 403, overloaded: 503, failed: 500 };

/** The retry chain reads the status: only a passing failure is tried again before the backup. */
export function nativeError(client: NativeClientId, failure: NativeFailure, message: string): APICallError {
  return new APICallError({
    message,
    url: `client:${client}`,
    requestBodyValues: {},
    statusCode: STATUS[failure],
    isRetryable: failure === "overloaded" || failure === "failed",
  });
}

const closers = new Map<string, () => void>();

/** Ties the model calls of one loop, so a waiting client can go on and never outlives the loop. */
export function openModelRun(): { providerOptions: { kou: { run: string } }; onEnd: () => void } {
  const run = randomUUID();
  return { providerOptions: { kou: { run } }, onEnd: () => { closers.get(run)?.(); closers.delete(run); } };
}

export function modelRunOf(options: LanguageModelV4CallOptions): string | undefined {
  const run = options.providerOptions?.["kou"]?.["run"];
  return typeof run === "string" ? run : undefined;
}

export function closeWithRun(run: string, close: () => void): void {
  closers.set(run, close);
}
