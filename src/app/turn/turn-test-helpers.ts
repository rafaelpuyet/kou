// Shared fixtures and helpers for the turn flow tests.
import type { LanguageModel, ToolSet } from "ai";
import { type MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { defaults } from "../../config/schema.js";
import type { ResolvedModel } from "../../llm/model-profiles.js";
import type { LoopContext } from "../../gateway/index.js";
import type { ProviderResult } from "../../llm/provider.js";
import { Policy } from "../../tools/policy.js";
import { createBaseTools } from "../../tools/registry.js";
import { createSendMessageTool } from "../../tools/send-message.js";
import { createHandleTurn } from "./turn.js";

export const USAGE = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
export const parts = (chunks: readonly unknown[]): never => convertArrayToReadableStream(chunks as never) as never;
export const textStream = (text: string) => parts([
  { type: "stream-start", warnings: [] }, { type: "text-start", id: "t0" },
  { type: "text-delta", id: "t0", delta: text }, { type: "text-end", id: "t0" },
  { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "stop" } },
]);
export const toolCallsStream = (calls: Array<[string, Record<string, unknown> | string]>, finish: "tool-calls" | "stop" = "tool-calls", text = "") => parts([
  { type: "stream-start", warnings: [] },
  ...(text === "" ? [] : [{ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", delta: text }, { type: "text-end", id: "t0" }]),
  ...calls.flatMap(([name, input], index) => [
    { type: "tool-input-start", id: `c${index + 1}`, toolName: name },
    { type: "tool-call", toolCallId: `c${index + 1}`, toolName: name, input: typeof input === "string" ? input : JSON.stringify(input) },
  ]),
  { type: "finish", usage: USAGE, finishReason: { unified: finish, raw: finish } },
]);
export const toolCallStream = (name: string, input: Record<string, unknown>, finish?: "tool-calls" | "stop", text?: string) =>
  toolCallsStream([[name, input]], finish, text);
export const gen = () => ({ content: [{ type: "text", text: "x" }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] }) as never;
export const errorStream = (err: Error) => new ReadableStream({ start(controller) { controller.error(err); } });
export const configFor = (dir: string) => ({ ...defaults, dataDir: dir });
export const testModel = (model = "test/model"): ResolvedModel => ({
  profile: "default", profileName: "Default", model, fallback: "",
  reasoning: "provider-default", fallbackReasoning: "provider-default",
  contextWindowOverride: null, fallbackContextWindowOverride: null,
});

export function depsFor(dir: string, model: MockLanguageModelV3) {
  const policy = new Policy({ dataDir: dir });
  const provider = (): ProviderResult => ({ kind: "openai-compatible", model: model as unknown as LanguageModel, provider: "test", modelId: "test/model", baseURL: "" });
  return {
    config: configFor(dir), dataDir: dir, skillsDirs: [], memoryLimits: { user: 1375, memory: 2200 }, systemChannel: "console",
    tools: { send_message: createSendMessageTool({ dataDir: dir, policy }, { used: false, silent: false }), clarify: createBaseTools({ dataDir: dir, policy })["clarify"] } as ToolSet,
    createProviderFor: provider, resolveModel: () => testModel(), enqueueJournal: async () => undefined,
  };
}

export const collector = (sink: string[]) => async (t: string): Promise<void> => { sink.push(t); };
export const run = (dir: string, model: MockLanguageModelV3, ctx: Partial<Pick<LoopContext, "deliver" | "ask" | "call">> = {}) =>
  createHandleTurn(depsFor(dir, model))("hola", { user: "me", signal: new AbortController().signal, ...ctx });
