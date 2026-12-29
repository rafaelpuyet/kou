// The Grok plan through the Grok Build the person installed and signed in to. It runs its own loop, unmodified.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LanguageModelV4Usage } from "@ai-sdk/provider";
import { nativeError, type NativeClient, type NativeEvent, type NativeFailure, type NativeLimits, type NativeModel, type NativeRequest, type NativeSession, type NativeStatus, type NativeToolResult } from "./client.js";
import { EventQueue } from "./event-queue.js";
import { grokHome, OWN_TOOL, PROFILE, systemWith, USE_TOOL } from "./grok-home.js";
import { findProgram, startProgram } from "./process.js";
import { ProgramRpc, type RpcMessage } from "./rpc.js";
import { serveTools, type ToolServer } from "./tool-server.js";

const QUESTION_MS = 20_000;
const SIGNED_IN = "cached_token";
const LEVELS = ["low", "medium", "high", "xhigh"];
const PERIODS: Record<string, number> = { USAGE_PERIOD_TYPE_WEEKLY: 10_080, USAGE_PERIOD_TYPE_MONTHLY: 43_200 };
/** Tools of the client that only reach Kou's. */
const HARMLESS = new Set([USE_TOOL, "search_tool"]);
/** Calls the client did not announce are taken together when they arrive at once. */
const TOGETHER_MS = 100;

export interface GrokOptions {
  program?: string;
}

const failure = (kind: NativeFailure, message: string): Error => nativeError("grok", kind, message);

function failureFor(status: number): Error {
  let kind: NativeFailure = "failed";
  if (status === 429 || status === 402) kind = "limit";
  else if (status === 401) kind = "signed-out";
  else if (status >= 500) kind = "overloaded";
  else if (status >= 400) kind = "not-allowed";
  return failure(kind, `Grok could not answer${status > 0 ? ` (${status})` : ""}.`);
}

const statusIn = (text: unknown): number => Number(/\b(?:status |\()([45]\d\d)\b/.exec(String(text))?.[1] ?? 0);

type Update = { sessionUpdate?: string } & Record<string, unknown>;
type Tokens = Partial<Record<"input_tokens" | "output_tokens" | "cache_read_input_tokens" | "reasoning_tokens", number>>;
interface Call { id: string; name: string; input: unknown; taken?: boolean }

function usageOf(calls: Tokens[]): LanguageModelV4Usage {
  const sum = (key: keyof Tokens): number => calls.reduce((total, tokens) => total + (tokens[key] ?? 0), 0);
  const [input, output, cacheRead, reasoning] = [sum("input_tokens"), sum("output_tokens"), sum("cache_read_input_tokens"), sum("reasoning_tokens")];
  return {
    // The client leaves what came from the cache out of its input.
    inputTokens: { total: input + cacheRead, noCache: input, cacheRead, cacheWrite: 0 },
    outputTokens: { total: output, text: Math.max(0, output - reasoning), reasoning },
  };
}

interface ListedModel { modelId: string; _meta?: { totalContextTokens?: number; reasoningEfforts?: Array<{ id: string }> } }
interface Opened { configOptions?: Array<{ id: string }>; models?: { currentModelId?: string; availableModels?: ListedModel[] } }

class GrokProgram {
  readonly rpc: ProgramRpc;
  readonly home = grokHome();

  constructor(program: string, onMessage: (message: RpcMessage) => void, onEnd: (error: Error) => void) {
    const child = startProgram(program, ["agent", "--no-leader", "stdio"], { cwd: this.home.work, env: this.home.env });
    this.rpc = new ProgramRpc(child, {
      client: "grok", label: "Grok", envelope: { jsonrpc: "2.0" }, codes: { [-32000]: "signed-out", [-32003]: "limit" },
      failureOf: ({ data }) => {
        const status = (data as { http_status?: number } | undefined)?.http_status;
        return status === undefined ? undefined : failureFor(status);
      },
      onMessage, onEnd,
    });
  }

  /** Without a sign-in of a plan nothing is started, so a key never pays instead. */
  async signIn(): Promise<void> {
    const { authMethods } = await this.rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "kou", title: "Kou", version: "1" } });
    if (!(authMethods as Array<{ id: string }> | undefined)?.some(({ id }) => id === SIGNED_IN)) throw failure("signed-out", "Grok is not signed in.");
    await this.rpc.call("authenticate", { methodId: SIGNED_IN });
  }
}

class GrokSession implements NativeSession {
  private readonly events = new EventQueue();
  private program: GrokProgram | undefined;
  private server: ToolServer | undefined;
  private sessionId: string | undefined;
  /** What the model has asked for in this step, as it is written, by its place. */
  private written = new Map<unknown, { id: string; name: string; input: string }>();
  private asked: Call[] = [];
  private spent: Tokens[] = [];
  private late: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly request: NativeRequest, options: GrokOptions) {
    this.run(request, options).catch((error: unknown) => this.fail((error as { statusCode?: number }).statusCode !== undefined
      ? error as Error : failure("failed", "Grok could not be prepared.")));
  }

  private async run(request: NativeRequest, options: GrokOptions): Promise<void> {
    const path = options.program ?? findProgram("grok");
    if (path === undefined) throw failure("missing", "Grok is not installed.");
    const server = request.tools.length > 0 ? await serveTools(request.tools, (name, input) => this.called(name, input)) : undefined;
    this.server = server;
    if (this.closed) { server?.close(); return; }
    this.program = new GrokProgram(path, (message) => this.receive(message), (error) => this.fail(error));
    const { rpc, home } = this.program;
    await this.program.signIn();
    const system = systemWith(request.system, request.tools);
    const sessionId = await home.save({ model: request.model, system, messages: request.messages });
    this.sessionId = sessionId;
    if (this.closed) { home.remove(sessionId); return; }
    const { models, configOptions } = await rpc.call("session/load", {
      sessionId, cwd: home.work,
      mcpServers: server === undefined ? [] : [{ type: "http", name: "kou", url: server.url, headers: [{ name: "Authorization", value: `Bearer ${server.token}` }] }],
      _meta: { systemPromptOverride: system, agentProfile: PROFILE },
    }) as Opened;
    if (models?.currentModelId !== request.model) throw failure("not-allowed", "This Grok plan does not offer the model.");
    const { reasoning } = request;
    if (reasoning !== undefined && reasoning !== "provider-default" && configOptions?.some(({ id }) => id === "reasoning_effort")) {
      await rpc.call("session/set_config_option", { sessionId, configId: "reasoning_effort", value: LEVELS.includes(reasoning) ? reasoning : "low" });
    }
    const { stopReason } = await rpc.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Answer my last message." }] });
    this.finish(stopReason === "max_tokens" ? "length" : stopReason === "refusal" ? "content-filter" : "stop");
  }

  private get names(): string[] {
    return this.request.tools.map((tool) => tool.name);
  }

  /** The id of the call the client has just started, whichever order they come in. */
  private called(name: string, input: unknown): string | undefined {
    if (this.closed || !this.names.includes(name)) return undefined;
    const free = this.asked.filter((call) => call.taken !== true && call.name === name);
    let call = free.find((candidate) => isDeepStrictEqual(candidate.input, input)) ?? free[0];
    if (call === undefined) {
      call = { id: `call_${randomUUID()}`, name, input };
      this.asked.push(call);
      this.events.push({ type: "tool-call", id: call.id, name, input: JSON.stringify(input) });
      clearTimeout(this.late);
      this.late = setTimeout(() => this.finish("tool-calls"), TOGETHER_MS);
    }
    call.taken = true;
    return call.id;
  }

  private receive({ id, method, params = {} }: RpcMessage): void {
    const update = params["update"] as Update | undefined;
    if (id !== undefined) {
      const { rawInput, _meta } = (params["toolCall"] ?? {}) as { rawInput?: { tool_name?: unknown }; _meta?: { "x.ai/tool"?: { name?: string } } };
      const own = _meta?.["x.ai/tool"]?.name === USE_TOOL && String(rawInput?.tool_name).startsWith(OWN_TOOL);
      const options = params["options"] as Array<{ optionId: string; kind: string }> | undefined;
      const chosen = options?.find((option) => option.kind === (own ? "allow_once" : "reject_once"));
      this.program?.rpc.send(method === "session/request_permission"
        ? { id, result: { outcome: chosen === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: chosen.optionId } } }
        : { id, error: { code: -32601, message: "Not available here." } });
    } else if (update !== undefined) this.update(update);
  }

  private update(update: Update): void {
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      this.events.write(kind === "agent_thought_chunk", String(this.spent.length), String((update["content"] as { text?: unknown } | undefined)?.text ?? ""));
    } else if (kind === "tool_call_delta_chunk") {
      const { tool_index: place, tool_call_id: id = "", name = "", arguments_delta: input = "" } = update;
      const known = this.written.get(place) ?? { id: "", name: "", input: "" };
      this.written.set(place, { id: known.id || String(id), name: known.name || String(name), input: known.input + String(input) });
    } else if (kind === "response_completed") {
      this.spent.push(update["usage"] as Tokens ?? {});
      this.settle();
    } else if (kind === "retry_state" && update["type"] === "retrying") {
      this.fail(failureFor(statusIn(update["reason"]) || 503));
    } else if (kind === "tool_call") {
      const tool = (update["_meta"] as { "x.ai/tool"?: { name?: string } } | undefined)?.["x.ai/tool"]?.name ?? String(update["title"]);
      if (!HARMLESS.has(tool)) this.fail(failure("missing", "Grok tried to use a tool that is not Kou's."));
    }
  }

  /** Every call of the step is known here, before the client starts the first. */
  private settle(): void {
    const calls = [...this.written.values()].flatMap(({ id, name, input }): Call[] => {
      try {
        const { tool_name: tool, tool_input } = JSON.parse(input) as { tool_name?: string; tool_input?: unknown };
        const own = tool?.startsWith(OWN_TOOL) === true ? tool.slice(OWN_TOOL.length) : "";
        return name === USE_TOOL && this.names.includes(own) ? [{ id, name: own, input: tool_input ?? {} }] : [];
      } catch {
        return [];
      }
    });
    this.written.clear();
    this.asked = calls;
    if (calls.length === 0) return;
    for (const call of calls) this.events.push({ type: "tool-call", id: call.id, name: call.name, input: JSON.stringify(call.input) });
    this.finish("tool-calls");
  }

  private finish(reason: "stop" | "tool-calls" | "length" | "content-filter"): void {
    this.events.push({ type: "finish", reason, ...(this.spent.length > 0 ? { usage: usageOf(this.spent) } : {}) });
    this.spent = [];
  }

  private fail(error: Error): void {
    this.events.push(error);
    this.stop();
  }

  private stop(): void {
    clearTimeout(this.late);
    this.program?.rpc.close();
    this.server?.close();
    if (this.sessionId !== undefined) this.program?.home.remove(this.sessionId);
  }

  read(): AsyncIterable<NativeEvent> {
    return this.events.read();
  }

  answer(results: NativeToolResult[]): void {
    this.server?.answer(results);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    this.events.close();
  }
}

/** Opens the client only to ask what the account offers: no model is called. */
async function ask<T>(path: string, question: (program: GrokProgram) => Promise<T>): Promise<T> {
  const program = new GrokProgram(path, () => undefined, () => undefined);
  const late = setTimeout(() => program.rpc.close(), QUESTION_MS);
  try {
    await program.signIn();
    return await question(program);
  } finally {
    clearTimeout(late);
    program.rpc.close();
  }
}

export function createGrokClient(options: GrokOptions = {}): NativeClient {
  const path = (): string | undefined => options.program ?? findProgram("grok");
  return {
    id: "grok",
    label: "Grok",
    start: (request) => new GrokSession(request, options),
    async status(): Promise<NativeStatus> {
      const program = path();
      if (program === undefined) return { installed: false, signedIn: false };
      return { installed: true, signedIn: await ask(program, async () => true).catch(() => false) };
    },
    async limits(): Promise<NativeLimits> {
      const program = path();
      if (program === undefined) throw failure("missing", "Grok is not installed.");
      const { config, subscription_tier: plan } = await ask(program, ({ rpc }) => rpc.call("_x.ai/billing", {})) as {
        config?: { creditUsagePercent?: number; currentPeriod?: { type?: string; end?: string } }; subscription_tier?: string | null;
      };
      const { creditUsagePercent: usedPercent, currentPeriod: period } = config ?? {};
      const minutes = PERIODS[period?.type ?? ""];
      return {
        ...(plan ? { plan } : {}),
        windows: usedPercent === undefined ? [] : [{ usedPercent, ...(minutes ? { minutes } : {}), ...(period?.end ? { resetsAt: period.end } : {}) }],
      };
    },
    async models(): Promise<NativeModel[]> {
      const program = path();
      if (program === undefined) return [];
      const { models } = await ask(program, async ({ rpc, home }) => {
        const opened = await rpc.call("session/new", { cwd: home.work, mcpServers: [], _meta: { agentProfile: PROFILE } }) as unknown as Opened & { sessionId: string };
        home.remove(opened.sessionId);
        return opened;
      });
      return (models?.availableModels ?? []).map(({ modelId, _meta }) => ({
        id: modelId, images: true, reasoningLevels: LEVELS.filter((level) => _meta?.reasoningEfforts?.some(({ id }) => id === level)),
        ...(_meta?.totalContextTokens === undefined ? {} : { context: _meta.totalContextTokens }),
      }));
    },
  };
}

export const grokClient = createGrokClient();
