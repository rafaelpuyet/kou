// Reads what Claude Code prints and turns it into the events of one model call after another.
import type { LanguageModelV4FinishReason, LanguageModelV4Usage } from "@ai-sdk/provider";
import { nativeError, type NativeEvent, type NativeFailure } from "./client.js";

type Json = Record<string, unknown>;

const REASONS: Record<string, LanguageModelV4FinishReason["unified"]> = {
  end_turn: "stop", stop_sequence: "stop", tool_use: "tool-calls", max_tokens: "length", model_context_window_exceeded: "length", refusal: "content-filter",
};
const FAILURES: Record<string, [NativeFailure, string]> = {
  authentication_failed: ["signed-out", "Claude Code is not signed in."],
  oauth_org_not_allowed: ["not-allowed", "This Claude account cannot be used here."],
  account_on_hold: ["not-allowed", "This Claude account is on hold."],
  billing_error: ["limit", "The Claude plan has no usage left."],
  model_not_found: ["not-allowed", "This Claude plan does not offer the model."],
  invalid_request: ["not-allowed", "Claude rejected the request."],
  overloaded: ["overloaded", "Claude is busy."],
  server_error: ["overloaded", "Claude is having problems."],
};
const PLAN_LIMIT = /hit your|usage limit|usage credits|limit reached/i;

const count = (value: unknown): number => typeof value === "number" ? value : 0;

function usageOf(usage: Json): LanguageModelV4Usage {
  const [noCache, cacheRead, cacheWrite, output] = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"].map((key) => count(usage[key])) as [number, number, number, number];
  return {
    inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text: undefined, reasoning: undefined },
  };
}

export class ClaudeStream {
  /** The harness name of a tool. */
  nameOf: (name: string) => string = (name) => name;
  private readonly events: NativeEvent[] = [];
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  private pending = "";
  private usage: Json = {};
  private reason = "";
  private call: { id: string; name: string; input: string } | undefined;
  private begun = false;
  private thinkingShown = false;
  private planRejected = false;

  async *read(): AsyncGenerator<NativeEvent> {
    while (true) {
      const event = this.events.shift();
      if (event !== undefined) {
        yield event;
        if (event.type === "finish") return;
        continue;
      }
      if (this.failure !== undefined) throw this.failure;
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }

  /** The first failure explains the rest. */
  fail(error: Error): void {
    this.failure ??= error;
    this.wake?.();
  }

  write(chunk: string): void {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      try {
        this.message(JSON.parse(line) as Json);
      } catch {
        // Anything that is not a message of the client is not for the harness.
      }
    }
  }

  private push(event: NativeEvent): void {
    this.events.push(event);
    this.wake?.();
  }

  private message(message: Json): void {
    if (message["parent_tool_use_id"] != null) return;
    const type = message["type"];
    if (type === "stream_event") this.stream(message["event"] as Json);
    // Thinking that arrives without its text still shows that the model works.
    else if (type === "system" && message["subtype"] === "thinking_tokens" && !this.thinkingShown) this.push({ type: "reasoning", delta: " " });
    // The backup is chosen by the harness, never an older model in silence.
    else if (type === "system" && message["subtype"] === "model_fallback") this.fail(nativeError("claude", "not-allowed", "Claude rejected this model or the request."));
    else if (type === "rate_limit_event") this.planRejected = (message["rate_limit_info"] as Json | undefined)?.["status"] === "rejected";
    else if (type === "assistant" && typeof message["error"] === "string") this.refused(message, JSON.stringify(message["message"]));
    else if (type === "result") this.refused(message, String(message["result"] ?? ""));
  }

  private refused(message: Json, detail: string): void {
    const error = String(message["error"] ?? "");
    const status = count(message["api_error_status"]);
    // The harness asks for more output itself, from the finish of the call.
    if (error === "max_output_tokens") return;
    const limit = this.planRejected || PLAN_LIMIT.test(detail);
    const [failure, text] = error === "rate_limit"
      ? limit ? FAILURES["billing_error"]! : FAILURES["overloaded"]!
      : FAILURES[status === 400 || status === 413 ? "invalid_request" : error] ?? ["failed", "Claude Code could not answer."];
    this.fail(nativeError("claude", failure, text));
  }

  private stream(event: Json): void {
    const type = event["type"];
    if (type === "message_start") {
      if (this.begun) this.fail(nativeError("claude", "overloaded", "Claude started its answer again."));
      this.begun = true;
      this.usage = { ...((event["message"] as Json)["usage"] as Json) };
    } else if (type === "content_block_start") {
      const block = event["content_block"] as Json;
      this.thinkingShown = false;
      if (block["type"] === "tool_use") this.call = { id: String(block["id"]), name: this.nameOf(String(block["name"])), input: "" };
    } else if (type === "content_block_delta") {
      this.delta(event["delta"] as Json);
    } else if (type === "content_block_stop" && this.call !== undefined) {
      const { id, name, input } = this.call;
      this.call = undefined;
      this.push({ type: "tool-call", id, name, input: input.trim() === "" ? "{}" : input });
    } else if (type === "message_delta") {
      this.reason = String((event["delta"] as Json | undefined)?.["stop_reason"] ?? "");
      const usage = Object.entries((event["usage"] as Json | undefined) ?? {}).filter(([, value]) => value != null);
      Object.assign(this.usage, Object.fromEntries(usage));
    } else if (type === "message_stop") {
      this.begun = false;
      this.push({ type: "finish", reason: REASONS[this.reason] ?? "other", usage: usageOf(this.usage) });
    }
  }

  private delta(delta: Json): void {
    if (delta["type"] === "text_delta" && delta["text"]) this.push({ type: "text", delta: String(delta["text"]) });
    else if (delta["type"] === "thinking_delta" && delta["thinking"]) {
      this.thinkingShown = true;
      this.push({ type: "reasoning", delta: String(delta["thinking"]) });
    }
    else if (delta["type"] === "input_json_delta" && this.call !== undefined) this.call.input += String(delta["partial_json"] ?? "");
  }
}
