// ChatGPT's plan through the official client the person installed and signed in to.
import type { LanguageModelV4Prompt, LanguageModelV4Usage } from "@ai-sdk/provider";
import { historyItems, splitTurn, toolAnswer, type TurnInput } from "./chatgpt-history.js";
import { ChatgptRpc, failure } from "./chatgpt-rpc.js";
import type { NativeClient, NativeEvent, NativeFailure, NativeLimits, NativeModel, NativeRequest, NativeSession, NativeStatus, NativeToolResult } from "./client.js";
import { MODEL_REASONING_LEVELS } from "../model-profiles.js";
import { EventQueue } from "./event-queue.js";
import { cutInTime, findProgram } from "./process.js";
import type { RpcMessage } from "./rpc.js";

/** Older versions ignore `isolatedDynamicTools` and would show their own tools to the model. */
const MIN_VERSION = [0, 179, 0] as const;
const QUESTION_MS = 20_000;

export interface ChatgptOptions {
  program?: string;
  /** Folder of the account; the person's own by default. */
  home?: string;
  /** Provider and extra settings of the client, for a model that is not OpenAI's. */
  provider?: string;
  overrides?: Record<string, string>;
}

function supported(version: string): boolean {
  const parts = version.split(".").map(Number);
  const index = MIN_VERSION.findIndex((min, at) => parts[at] !== min);
  return index < 0 || (parts[index] ?? 0) > MIN_VERSION[index]!;
}

function turnFailure(error: { codexErrorInfo?: unknown } | null | undefined): Error {
  const info = error?.codexErrorInfo;
  const [name, detail] = info !== null && typeof info === "object" ? Object.entries(info)[0] ?? ["other", null] : [String(info ?? "other"), null];
  const status = (detail as { httpStatusCode?: number | null } | null)?.httpStatusCode ?? undefined;
  let kind: NativeFailure = "failed";
  if (/SpendLimitExceeded$|^usageLimitExceeded$|^sessionBudgetExceeded$/.test(name)) kind = "limit";
  else if (name === "unauthorized" || status === 401) kind = "signed-out";
  else if (/Policy|^modelNotFound$|^badRequest$|^contextWindowExceeded$|^inferenceHookDenied$/.test(name) && name !== "policyCapacityUnavailable") kind = "not-allowed";
  else if (status === 402) kind = "limit";
  else if (status === 403) kind = "not-allowed";
  else if (/^serverOverloaded$|^rateLimitExceeded$|^policyCapacityUnavailable$|^flexUnavailable$/.test(name) || status === 429 || status === 503) kind = "overloaded";
  return failure(kind, `ChatGPT could not answer (${name}${status === undefined ? "" : ` ${status}`}).`);
}

type Counts = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number };

function usageOf(counts: Counts): LanguageModelV4Usage {
  const { inputTokens: input, cachedInputTokens: read, cacheWriteInputTokens: write, outputTokens: output, reasoningOutputTokens: reasoning } = counts;
  return {
    inputTokens: { total: input, noCache: Math.max(0, input - read - write), cacheRead: read, cacheWrite: write },
    outputTokens: { total: output, text: Math.max(0, output - reasoning), reasoning },
  };
}

class ChatgptSession implements NativeSession {
  private readonly events = new EventQueue();
  private readonly names: Set<string>;
  /** Requests of the client that wait for the harness, and answers that came before their request. */
  private readonly asked = new Map<string, number | string>();
  private readonly answers = new Map<string, NativeToolResult["output"]>();
  private thread = "";
  private effort: string | undefined;
  private turn: string | undefined;
  private calls = 0;
  private counts: Counts | undefined;
  private rpc: ChatgptRpc | undefined;
  private closed = false;
  private failed = false;
  /** The turn that was cut, until it is over. What it still says is not for anybody. */
  private stopping: Promise<unknown> | undefined;
  private muted = false;

  constructor(request: NativeRequest, options: ChatgptOptions) {
    this.names = new Set(request.tools.map((tool) => tool.name));
    void this.run(request, options).catch((error: unknown) => this.fail(error));
  }

  private async run(request: NativeRequest, options: ChatgptOptions): Promise<void> {
    const program = options.program ?? findProgram("codex");
    if (program === undefined) throw failure("missing", "ChatGPT's client is not installed.");
    const rpc = new ChatgptRpc(program, options, (message) => this.receive(message), (error) => this.fail(error));
    this.rpc = rpc;
    if (!supported(await rpc.open())) throw failure("missing", "ChatGPT's client needs an update.");
    const started = await rpc.call("thread/start", {
      model: request.model,
      modelProvider: options.provider ?? "openai",
      ephemeral: true,
      isolatedDynamicTools: true,
      environments: [],
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: request.system,
      developerInstructions: "",
      dynamicTools: request.tools.map(({ name, description, inputSchema }) => ({ type: "function", name, description: description ?? "", inputSchema })),
      experimentalRawEvents: true,
    });
    this.thread = (started["thread"] as { id: string }).id;
    const { history, input } = splitTurn(historyItems(request.messages));
    if (history.length > 0) await rpc.call("thread/inject_items", { threadId: this.thread, items: history });
    this.effort = request.reasoning === "provider-default" ? undefined : request.reasoning;
    await this.begin(input);
  }

  private async begin(input: TurnInput[]): Promise<void> {
    await this.rpc?.call("turn/start", { threadId: this.thread, input, summary: "auto", ...(this.effort === undefined ? {} : { effort: this.effort }) });
  }

  private fail(error: unknown): void {
    this.failed = true;
    this.events.push(error instanceof Error ? error : new Error(String(error)));
  }

  /** The same thread keeps its cache. What is added to an open turn goes right after the results it waits for. */
  resume(messages: LanguageModelV4Prompt, results: NativeToolResult[]): boolean {
    if (this.closed || this.failed) return false;
    const input = historyItems(messages).flatMap((item) => splitTurn([item]).input);
    const added = results.length === 0
      ? cutInTime(Promise.resolve(this.stopping)).then(() => this.begin(input))
      : this.rpc?.call("turn/steer", { threadId: this.thread, expectedTurnId: this.turn, input }).then(() => this.answer(results));
    added?.catch((error: unknown) => this.fail(error));
    return true;
  }

  interrupt(): boolean {
    if (this.closed || this.failed || this.turn === undefined || this.rpc === undefined) return false;
    this.muted = true;
    this.calls = 0;
    this.counts = undefined;
    this.asked.clear();
    this.answers.clear();
    this.events.drop();
    // It may have just finished by itself.
    this.stopping = this.rpc.call("turn/interrupt", { threadId: this.thread, turnId: this.turn }).catch(() => undefined);
    return true;
  }

  private receive({ id, method, params = {} }: RpcMessage): void {
    if (id !== undefined) {
      if (method === "item/tool/call" && !this.muted) {
        this.asked.set(String(params["callId"]), id);
        this.settle();
      } else this.rpc?.send({ id, error: { code: -32601, message: "Not available here." } });
      return;
    }
    if (method === "turn/started") {
      this.turn = (params["turn"] as { id: string }).id;
      this.muted = false;
    } else if (this.muted) return;
    // The client announces the injected history as if it were new: taking it would run old calls again.
    else if (method?.startsWith("raw") && (this.turn === undefined || params["turnId"] !== this.turn)) return;
    else if (method === "item/agentMessage/delta") this.events.write(false, String(params["itemId"]), String(params["delta"]));
    else if (method === "item/reasoning/summaryTextDelta") this.events.write(true, `${params["itemId"]}:${params["summaryIndex"]}`, String(params["delta"]));
    else if (method === "item/reasoning/textDelta") this.events.write(true, `${params["itemId"]}:text`, String(params["delta"]));
    else if (method === "rawResponseItem/completed") this.callOf(params["item"] as Record<string, unknown>);
    else if (method === "rawResponse/completed") this.endOfCall(params["usage"] as Counts | null);
    else if (method === "turn/completed") {
      const turn = params["turn"] as { status: string; error: { codexErrorInfo?: unknown } | null };
      if (turn.status === "completed") this.finish("stop");
      else this.fail(turnFailure(turn.error));
    }
  }

  private callOf(item: Record<string, unknown>): void {
    const name = String(item["name"]);
    if (item["type"] !== "function_call" || !this.names.has(name)) return;
    this.calls += 1;
    this.events.push({ type: "tool-call", id: String(item["call_id"]), name, input: String(item["arguments"]) });
  }

  /** The model call is over: from here no more tool calls can join this step. */
  private endOfCall(usage: Counts | null): void {
    if (usage !== null) {
      const before = this.counts;
      this.counts = before === undefined ? usage : Object.fromEntries(
        Object.entries(before).map(([key, value]) => [key, value + usage[key as keyof Counts]]),
      ) as unknown as Counts;
    }
    if (this.calls > 0) this.finish("tool-calls");
  }

  private finish(reason: "stop" | "tool-calls"): void {
    this.events.push({ type: "finish", reason, ...(this.counts === undefined ? {} : { usage: usageOf(this.counts) }) });
    this.calls = 0;
    this.counts = undefined;
  }

  read(): AsyncGenerator<NativeEvent> {
    return this.events.read();
  }

  answer(results: NativeToolResult[]): void {
    for (const { id, output } of results) this.answers.set(id, output);
    this.settle();
  }

  private settle(): void {
    for (const [callId, output] of this.answers) {
      const id = this.asked.get(callId);
      if (id === undefined) continue;
      this.asked.delete(callId);
      this.answers.delete(callId);
      this.rpc?.send({ id, result: toolAnswer(output) });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rpc?.close();
    this.events.close();
  }
}

/** Opens the client only to ask it something. */
async function ask<T>(program: string, options: ChatgptOptions, question: (rpc: ChatgptRpc, version: string) => Promise<T>): Promise<T> {
  const rpc = new ChatgptRpc(program, options, () => undefined, () => undefined);
  const late = setTimeout(() => rpc.close(), QUESTION_MS);
  try {
    return await question(rpc, await rpc.open());
  } finally {
    clearTimeout(late);
    rpc.close();
  }
}

type RateWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null } | null;
type RateLimits = { limitId: string | null; limitName: string | null; planType: string | null; primary: RateWindow; secondary: RateWindow };

const windowsOf = ({ limitName, primary, secondary }: RateLimits): NativeLimits["windows"] => [primary, secondary].flatMap((window) => window === null ? [] : [{
  usedPercent: window.usedPercent,
  ...(limitName ? { name: limitName } : {}),
  ...(window.windowDurationMins === null ? {} : { minutes: window.windowDurationMins }),
  ...(window.resetsAt === null ? {} : { resetsAt: new Date(window.resetsAt * 1000).toISOString() }),
}]);

type ListedModel = { model: string; hidden: boolean; inputModalities?: string[]; supportedReasoningEfforts?: Array<{ reasoningEffort: string }> };

export function createChatgptClient(options: ChatgptOptions = {}): NativeClient {
  const program = (): string | undefined => options.program ?? findProgram("codex");
  return {
    id: "chatgpt",
    label: "ChatGPT",
    start: (request) => new ChatgptSession(request, options),
    async status(): Promise<NativeStatus> {
      const path = program();
      if (path === undefined) return { installed: false, signedIn: false };
      try {
        return await ask(path, options, async (rpc, version) => {
          const { account } = await rpc.call("account/read", { refreshToken: false });
          return { installed: true, signedIn: supported(version) && (account as { type?: string } | null)?.type === "chatgpt", version };
        });
      } catch {
        return { installed: true, signedIn: false };
      }
    },
    async limits(): Promise<NativeLimits> {
      const path = program();
      if (path === undefined) throw failure("missing", "ChatGPT's client is not installed.");
      const { rateLimits, rateLimitsByLimitId } = await ask(path, options, (rpc) => rpc.call("account/rateLimits/read", {})) as {
        rateLimits: RateLimits; rateLimitsByLimitId?: Record<string, RateLimits> | null;
      };
      return {
        ...(rateLimits.planType ? { plan: rateLimits.planType } : {}),
        windows: Object.values(rateLimitsByLimitId ?? { main: rateLimits }).flatMap(windowsOf),
      };
    },
    async models(): Promise<NativeModel[]> {
      const path = program();
      if (path === undefined) return [];
      return ask(path, options, async (rpc) => {
        const found: ListedModel[] = [];
        let cursor: unknown = null;
        do {
          const page = await rpc.call("model/list", { cursor });
          found.push(...(page["data"] as ListedModel[]));
          cursor = page["nextCursor"] ?? null;
        } while (cursor !== null);
        return found.filter((model) => !model.hidden).map((model) => ({
          id: model.model,
          images: model.inputModalities?.includes("image") ?? false,
          reasoningLevels: (model.supportedReasoningEfforts ?? []).map((level) => level.reasoningEffort)
            .filter((level) => MODEL_REASONING_LEVELS.includes(level)),
        }));
      });
    },
  };
}

export const chatgptClient = createChatgptClient();
