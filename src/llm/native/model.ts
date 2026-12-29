import { ReadableStream as WebStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4FunctionTool, LanguageModelV4Prompt, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import { closeWithRun, modelRunOf, type NativeClient, type NativeSession, type NativeToolResult } from "./client.js";
import { park, placeOf, resumeParked, type Said } from "./parked.js";

const NO_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

interface Waiting {
  session: NativeSession;
  prompt: LanguageModelV4Prompt;
  tools: LanguageModelV4FunctionTool[];
  said: Said;
}

const waiting = new Map<string, Waiting>();

/** The results the client waits for, when this request is exactly its next step. */
function resultsFor(held: Waiting, prompt: LanguageModelV4Prompt, tools: LanguageModelV4FunctionTool[]): NativeToolResult[] | undefined {
  const { length } = held.prompt;
  const last = prompt.at(-1);
  if (prompt.length !== length + 2 || prompt[length]?.role !== "assistant" || last?.role !== "tool") return undefined;
  if (!isDeepStrictEqual(prompt.slice(0, length), held.prompt) || !isDeepStrictEqual(tools, held.tools)) return undefined;
  const results = last.content.flatMap((part) => part.type === "tool-result" ? [{ id: part.toolCallId, output: part.output }] : []);
  return results.length === held.said.calls.length && held.said.calls.every(({ id }) => results.some((result) => result.id === id)) ? results : undefined;
}

/** Presents an official client as one more model, so the harness keeps ruling the turn. */
export function nativeModel(client: NativeClient, modelId: string): LanguageModelV4 {
  const doStream = async (options: LanguageModelV4CallOptions): Promise<{ stream: ReadableStream<LanguageModelV4StreamPart> }> => {
    options.abortSignal?.throwIfAborted();
    const run = modelRunOf(options);
    const tools = options.toolChoice?.type === "none" ? [] : (options.tools ?? []).filter((tool) => tool.type === "function");
    const held = run === undefined ? undefined : waiting.get(run);
    if (run !== undefined) waiting.delete(run);
    const results = held === undefined ? undefined : resultsFor(held, options.prompt, tools);
    const system = options.prompt.flatMap((message) => message.role === "system" ? [message.content] : []).join("\n\n");
    const place = tools.length === 0 ? undefined : placeOf(client.id, modelId, system, tools, options.reasoning);
    const parked = results !== undefined || place === undefined ? undefined : resumeParked(place, options.prompt);
    let session: NativeSession;
    if (held !== undefined && results !== undefined) {
      session = held.session;
      session.answer(results);
    } else {
      held?.session.close();
      session = parked ?? client.start({
        model: modelId,
        system,
        messages: options.prompt.filter((message) => message.role !== "system"),
        tools,
        reasoning: options.reasoning,
      });
    }
    const close = (): void => {
      if (run !== undefined) waiting.delete(run);
      options.abortSignal?.removeEventListener("abort", close);
      session.close();
    };
    options.abortSignal?.addEventListener("abort", close, { once: true });
    const said: Said = { text: "", calls: [] };
    const keep = (): boolean => {
      if (place === undefined || session.resume === undefined || options.abortSignal?.aborted) return false;
      options.abortSignal?.removeEventListener("abort", close);
      park(place, session, options.prompt, said);
      return true;
    };
    if (run !== undefined) {
      closeWithRun(run, () => {
        if (waiting.get(run)?.session === session && keep()) waiting.delete(run);
        else if (!done) close();
      });
    }
    let done = false;

    const parts = async function* (): AsyncGenerator<LanguageModelV4StreamPart> {
      let open: { kind: "text" | "reasoning"; id: string } | undefined;
      let blocks = 0;
      let kept = false;
      const endBlock = function* (): Generator<LanguageModelV4StreamPart> {
        if (open !== undefined) yield { type: `${open.kind}-end`, id: open.id };
        open = undefined;
      };
      yield { type: "stream-start", warnings: [] };
      try {
        for await (const event of session.read()) {
          options.abortSignal?.throwIfAborted();
          if (event.type === "text" || event.type === "reasoning") {
            if (event.type === "text") said.text += event.delta;
            if (open?.kind !== event.type) {
              yield* endBlock();
              open = { kind: event.type, id: String(blocks++) };
              yield { type: `${open.kind}-start`, id: open.id };
            }
            yield { type: `${event.type}-delta`, id: open.id, delta: event.delta };
            continue;
          }
          yield* endBlock();
          if (event.type === "tool-call") {
            said.calls.push(event);
            yield { type: "tool-call", toolCallId: event.id, toolName: event.name, input: event.input };
            continue;
          }
          if (event.reason === "tool-calls" && run !== undefined) {
            waiting.set(run, { session, prompt: options.prompt, tools, said });
            kept = true;
          } else if (event.reason === "stop") {
            done = kept = keep();
          }
          yield { type: "finish", usage: event.usage ?? NO_USAGE, finishReason: { unified: event.reason, raw: event.reason } };
          return;
        }
        options.abortSignal?.throwIfAborted();
        throw new Error("the client ended without finishing its answer");
      } finally {
        if (!kept) close();
      }
    };
    return { stream: WebStream.from(parts()) as unknown as ReadableStream<LanguageModelV4StreamPart> };
  };
  return {
    specificationVersion: "v4",
    provider: client.id,
    modelId,
    supportedUrls: {},
    doStream,
    // Every call of the product streams.
    doGenerate: async () => { throw new Error("official clients only stream"); },
  };
}
