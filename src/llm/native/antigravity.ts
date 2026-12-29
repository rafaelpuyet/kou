// Google's plan through the Antigravity the person installed and signed in to. It runs its own loop, unmodified.
import { randomUUID } from "node:crypto";
import type { LanguageModelV4Prompt, LanguageModelV4Usage } from "@ai-sdk/provider";
import { processEnv } from "../../env.js";
import { join } from "node:path";
import { childEnv } from "../../tools/context/context-env.js";
import { earlierConversation, writeEarlier, type Turns } from "./antigravity-history.js";
import { AGENT, createHome } from "./antigravity-home.js";
import { conversationOf, promptOf, type PromptBlock } from "./antigravity-prompt.js";
import { nativeError, type NativeClient, type NativeEvent, type NativeFailure, type NativeLimits, type NativeModel, type NativeRequest, type NativeSession, type NativeStatus, type NativeToolResult } from "./client.js";
import { EventQueue } from "./event-queue.js";
import { cutInTime, findProgram, privateFolder, startProgram, stopProgram } from "./process.js";
import { ProgramRpc, type RpcMessage } from "./rpc.js";
import { serveTools, type ToolServer } from "./tool-server.js";

const QUESTION_MS = 20_000;
const READY_MS = 15_000;
const LEVELS = ["low", "medium", "high", "xhigh"];
const LEVEL = /-(low|medium|high|xhigh)$/;
const OWN_TOOL = `mcp_${AGENT}_`;
/** What the client keeps for itself in a restricted agent: they reach nothing but the harness. */
const INERT = new Set(["manage_task", "list_resources", "read_resource"]);
/** Only its unrestricted agent offers it. */
const UNRESTRICTED = "goal";
const KEPT = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
const SETTINGS = { AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_MODEL_API_MAX_RETRIES: "0" };

function environment(): Record<string, string> {
  const env = processEnv();
  return childEnv({ ...Object.fromEntries(KEPT.map((name) => [name, env[name]])), ...SETTINGS });
}

export interface AntigravityOptions {
  program?: string;
}

const failure = (kind: NativeFailure, message: string): Error => nativeError("antigravity", kind, message);

type Update = { sessionUpdate?: string } & Record<string, unknown>;
type Tokens = Partial<Record<"inputTokens" | "outputTokens" | "cachedReadTokens" | "cachedWriteTokens" | "thoughtTokens", number>>;

/** The client counts the whole turn; each model call reports what it added. */
function usageBetween(before: Tokens, after: Tokens): LanguageModelV4Usage {
  const [noCache, output, cacheRead, cacheWrite, reasoning] = (["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"] as const)
    .map((key) => Math.max(0, (after[key] ?? 0) - (before[key] ?? 0))) as [number, number, number, number, number];
  return {
    inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text: Math.max(0, output - reasoning), reasoning },
  };
}

/** The client writes its failures as if the model had said them. */
function failureIn(text: string): Error | undefined {
  if (!/^\s*⚠ (?:agent executor error:|[^\n]*\bquota reached\b)/i.test(text)) return undefined;
  const status = Number(/\b(?:error|code|status)\W{0,3}([45]\d\d)\b/i.exec(text.replace("executor error", ""))?.[1] ?? 0);
  let kind: NativeFailure = "failed";
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(text)) kind = "limit";
  else if (status === 401 || /UNAUTHENTICATED/.test(text)) kind = "signed-out";
  else if (status >= 500) kind = "overloaded";
  else if (status >= 400) kind = "not-allowed";
  return failure(kind, `Antigravity could not answer${status > 0 ? ` (${status})` : ""}.`);
}

interface Opened {
  sessionId: string;
  models: string[];
  /** The account has a plan. */
  plan: boolean;
}

/** One running client with its private configuration. */
class AntigravityProgram {
  readonly rpc: ProgramRpc;
  private readonly folder;

  constructor(program: string, system: string, tools: { server: ToolServer; names: string[] } | undefined,
    onMessage: (message: RpcMessage) => void, onEnd: (error: Error) => void) {
    const folder = createHome(system, tools);
    this.folder = folder;
    const child = startProgram(program, [
      "acp", "--gemini-dir", folder.home, "--agent", AGENT, "--process-per-session", "--disable-telemetry", "--include-default-customizations=false",
    ], { cwd: folder.work, env: environment() });
    child.on("error", folder.remove);
    child.on("close", folder.remove);
    this.rpc = new ProgramRpc(child, {
      client: "antigravity", label: "Antigravity", envelope: { jsonrpc: "2.0" }, codes: { [-32000]: "signed-out" }, onMessage, onEnd,
    });
  }

  async open(): Promise<Opened> {
    await this.rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "kou", title: "Kou", version: "1" } });
    return this.newConversation();
  }

  async newConversation(): Promise<Opened> {
    const { sessionId, models, _meta } = await this.rpc.call("session/new", { cwd: this.folder.work, mcpServers: [] }) as {
      sessionId: string; models?: { availableModels?: Array<{ modelId: string }> }; _meta?: { antigravity?: { tier?: unknown } };
    };
    return { sessionId, models: (models?.availableModels ?? []).map(({ modelId }) => modelId), plan: _meta?.antigravity?.tier !== undefined };
  }

  /** Puts the earlier turns in a conversation just opened and opens it again with them. */
  async recall(sessionId: string, steps: Parameters<typeof writeEarlier>[2]): Promise<void> {
    await this.rpc.call("session/close", { sessionId });
    await writeEarlier(join(this.folder.home, "antigravity-cli", "conversations", `${sessionId}.db`), sessionId, steps);
    await this.rpc.call("session/load", { sessionId, cwd: this.folder.work, mcpServers: [] });
  }
}

class AntigravitySession implements NativeSession {
  private readonly events = new EventQueue();
  private program: AntigravityProgram | undefined;
  private server: ToolServer | undefined;
  private seen: Tokens = {};
  private reported: Tokens = {};
  private ready: (commands: string[]) => void = () => undefined;
  private commands = this.nextCommands();
  /** What the client tells back of the earlier conversation while it opens it. */
  private replay: { said: string; calls: string[] } | undefined;
  private closed = false;
  private sessionId = "";
  /** The message being answered. The client lets go of it as soon as it receives another. */
  private asking: Promise<void> = Promise.resolve();
  private asked = 0;
  private stopped = false;
  /** The answer was cut: what the client still says of it is not for anybody. */
  private muted = false;
  /** Something that looks like a notice of the client, until a model call is counted. */
  private notice = "";

  constructor(request: NativeRequest, options: AntigravityOptions) {
    this.run(request, options).catch((error: unknown) => this.fail((error as { statusCode?: number }).statusCode !== undefined
      ? error as Error : failure("failed", "Antigravity could not be prepared.")));
  }

  private async run(request: NativeRequest, options: AntigravityOptions): Promise<void> {
    const path = options.program ?? findProgram("agy");
    if (path === undefined) throw failure("missing", "Antigravity is not installed.");
    const names = request.tools.map((tool) => tool.name);
    const server = names.length > 0 ? await serveTools(request.tools, (name, input) => this.called(names, name, input)) : undefined;
    this.server = server;
    if (this.closed) { server?.close(); return; }
    this.program = new AntigravityProgram(path, request.system, server && { server, names }, (message) => this.receive(message), (error) => this.fail(error));
    const { rpc } = this.program;
    let { sessionId, models, plan } = await this.program.open();
    if (models.length === 0) throw plan ? failure("failed", "Antigravity did not list its models.") : failure("signed-out", "Antigravity is not signed in.");
    await this.restricted();
    const { past, now } = conversationOf(request.messages);
    const recalled = past.length > 0 && await this.recall(this.program, sessionId, past);
    if (past.length > 0) {
      if (!recalled) {
        this.commands = this.nextCommands();
        ({ sessionId } = await this.program.newConversation());
      }
      await this.restricted();
    }
    await rpc.call("session/set_model", { sessionId, modelId: modelFor(models, request) });
    this.sessionId = sessionId;
    this.asking = this.ask(promptOf(now, recalled ? [] : past));
    await this.asking;
  }

  private async ask(prompt: PromptBlock[]): Promise<void> {
    const asked = ++this.asked;
    this.muted = false;
    this.notice = "";
    this.seen = this.reported = {};
    const { stopReason } = await this.program!.rpc.call("session/prompt", { sessionId: this.sessionId, prompt });
    if (asked === this.asked) this.finish(stopReason === "max_tokens" ? "length" : stopReason === "refusal" ? "content-filter" : "stop");
  }

  /** The same conversation keeps its cache. With a call waiting, the message has to be there before its result. */
  resume(messages: LanguageModelV4Prompt, results: NativeToolResult[]): boolean {
    if (this.closed || this.stopped) return false;
    const before = this.asking;
    const prompt = promptOf(conversationOf(messages).now);
    this.asking = this.muted ? cutInTime(before).then(() => this.ask(prompt)) : this.ask(prompt);
    this.asking.catch((error: unknown) => this.fail(error as Error));
    if (results.length > 0) void before.then(() => this.answer(results), () => undefined);
    return true;
  }

  interrupt(): boolean {
    if (this.closed || this.stopped || this.sessionId === "") return false;
    this.asked += 1;
    this.muted = true;
    this.events.drop();
    this.program?.rpc.send({ method: "session/cancel", params: { sessionId: this.sessionId } });
    return true;
  }

  private nextCommands(): Promise<string[]> {
    return new Promise((resolve) => { this.ready = resolve; });
  }

  /** Without its restrictions the client would use its own tools on this computer. */
  private async restricted(): Promise<void> {
    const late = setTimeout(() => this.ready([UNRESTRICTED]), READY_MS);
    const commands = await this.commands;
    clearTimeout(late);
    if (commands.includes(UNRESTRICTED)) throw failure("missing", "This version of Antigravity cannot be limited to Kou's tools.");
  }

  /** False when this version does not tell back exactly the same conversation. */
  private async recall(program: AntigravityProgram, sessionId: string, past: Turns): Promise<boolean> {
    const { steps, said, calls } = earlierConversation(past, (name) => OWN_TOOL + name);
    const replay = { said: "", calls: [] as string[] };
    this.replay = replay;
    this.commands = this.nextCommands();
    try {
      await program.recall(sessionId, steps);
      const plain = (text: string): string => text.replace(/\s/g, "");
      return plain(replay.said) === plain(said) && replay.calls.join() === calls.join();
    } catch {
      return false;
    } finally {
      this.replay = undefined;
    }
  }

  /** One tool at a time: the client asks for the next once it has this result. */
  private called(names: string[], name: string, input: unknown): string | undefined {
    if (this.closed || this.muted || !names.includes(name)) return undefined;
    const id = `call_${randomUUID()}`;
    this.events.push({ type: "tool-call", id, name, input: JSON.stringify(input) });
    this.finish("tool-calls");
    return id;
  }

  private receive({ id, method, params = {} }: RpcMessage): void {
    if (id !== undefined) {
      const name = String((params["toolCall"] as { name?: unknown } | undefined)?.name);
      this.program?.rpc.send(method === "session/request_permission"
        ? { id, result: { outcome: { outcome: "selected", optionId: name.startsWith(OWN_TOOL) ? "allow" : "deny" } } }
        : { id, error: { code: -32601, message: "Not available here." } });
      return;
    }
    if (method === "session/update") this.update(params["update"] as Update);
  }

  private update(update: Update): void {
    const kind = update.sessionUpdate;
    if (this.replay !== undefined && /_chunk$|^tool_call/.test(String(kind))) {
      if (kind === "user_message_chunk" || kind === "agent_message_chunk") this.replay.said += String((update["content"] as { text?: unknown } | undefined)?.text ?? "");
      else if (kind === "tool_call") this.replay.calls.push(String(update["toolCallId"]));
      return;
    }
    if (this.muted && /_chunk$|^usage_update$/.test(String(kind))) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const text = String((update["content"] as { text?: unknown } | undefined)?.text ?? "");
      const failed = kind === "agent_message_chunk" ? failureIn(text) : undefined;
      if (failed !== undefined) this.fail(failed);
      else if (kind === "agent_message_chunk" && this.seen === this.reported && (this.notice !== "" || /^\s*⚠/.test(text))) this.notice += text;
      else this.events.write(kind === "agent_thought_chunk", String(update["messageId"]), text);
    } else if (kind === "usage_update") {
      this.seen = (update["_meta"] as { antigravity?: { turnUsage?: Tokens } } | undefined)?.antigravity?.turnUsage ?? this.seen;
      if (this.notice !== "" && this.seen !== this.reported) {
        this.events.write(false, "notice", this.notice);
        this.notice = "";
      }
    } else if (kind === "available_commands_update") {
      this.ready((update["availableCommands"] as Array<{ name: string }>).map(({ name }) => name));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const name = String(update["name"]);
      if (!name.startsWith(OWN_TOOL) && !INERT.has(name) && update["status"] !== "failed") {
        this.fail(failure("missing", "Antigravity tried to use a tool that is not Kou's."));
      }
    }
  }

  private finish(reason: "stop" | "tool-calls" | "length" | "content-filter"): void {
    const added = this.seen !== this.reported;
    // No model answered: the client only told what went wrong, in words that change with its version.
    if (this.notice !== "") {
      this.fail(failure("failed", "Antigravity could not answer."));
      return;
    }
    this.events.push({ type: "finish", reason, ...(added ? { usage: usageBetween(this.reported, this.seen) } : {}) });
    this.reported = this.seen;
  }

  private fail(error: Error): void {
    this.events.push(error);
    this.stop();
  }

  private stop(): void {
    this.stopped = true;
    this.program?.rpc.close();
    this.server?.close();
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

/** The client names each level of thinking as a model of its own. */
function modelFor(models: string[], { model, reasoning }: NativeRequest): string {
  const levels = LEVELS.filter((level) => models.includes(`${model}-${level}`));
  if (levels.length === 0) {
    if (models.includes(model)) return model;
    throw failure("not-allowed", "This Google plan does not offer the model.");
  }
  const wanted = reasoning === undefined || reasoning === "provider-default" ? "medium" : reasoning;
  return `${model}-${levels.includes(wanted) ? wanted : LEVELS.includes(wanted) ? levels.at(-1) : levels[0]}`;
}

function modelsOf(ids: string[]): NativeModel[] {
  const found = new Map<string, string[]>();
  for (const id of ids) {
    const level = LEVEL.exec(id)?.[1];
    const base = level === undefined ? id : id.slice(0, -level.length - 1);
    found.set(base, [...found.get(base) ?? [], ...(level === undefined ? [] : [level])]);
  }
  return [...found].map(([id, levels]) => ({
    id, images: true, reasoningLevels: LEVELS.filter((level) => levels.includes(level)), ...(id.startsWith("gemini-") ? { context: 1_048_576 } : {}),
  }));
}

/** Opens the client only to ask what the account offers: no model is called. */
async function ask(path: string): Promise<Opened> {
  const program = new AntigravityProgram(path, "", undefined, () => undefined, () => undefined);
  const late = setTimeout(() => program.rpc.close(), QUESTION_MS);
  try {
    return await program.open();
  } finally {
    clearTimeout(late);
    program.rpc.close();
  }
}

const PERIODS: Record<string, number> = { "5h": 300, five_hour: 300, daily: 1_440, weekly: 10_080, monthly: 43_200 };
interface Bucket { name?: string; window?: string; remaining_fraction?: number; reset_time?: string }

/** Its own command for this, which calls no model. */
async function limits(path: string): Promise<NativeLimits> {
  const child = startProgram(path, ["usage", "--output-format", "json"], { cwd: privateFolder("antigravity"), env: environment() });
  const late = setTimeout(() => stopProgram(child), QUESTION_MS);
  child.stdin.on("error", () => undefined).end();
  child.stderr.resume();
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  await new Promise<void>((resolve, reject) => { child.once("close", () => resolve()).once("error", reject); }).finally(() => clearTimeout(late));
  const { command } = JSON.parse(out) as { command?: { data?: { groups?: Array<{ name?: string; buckets?: Bucket[] }> } } };
  const groups = command?.data?.groups;
  if (groups === undefined) throw failure("failed", "Antigravity did not say how much of the plan is left.");
  return { windows: groups.flatMap(({ name, buckets = [] }) => buckets.flatMap(({ remaining_fraction: left, reset_time: resetsAt, window }) => {
    const minutes = PERIODS[window ?? ""];
    return left === undefined ? [] : [{
      usedPercent: Math.round((1 - left) * 100),
      ...(groups.length > 1 && name ? { name } : {}), ...(minutes ? { minutes } : {}), ...(resetsAt ? { resetsAt } : {}),
    }];
  })) };
}

export function createAntigravityClient(options: AntigravityOptions = {}): NativeClient {
  const path = (): string | undefined => options.program ?? findProgram("agy");
  return {
    id: "antigravity",
    label: "Antigravity",
    start: (request) => new AntigravitySession(request, options),
    async status(): Promise<NativeStatus> {
      const program = path();
      if (program === undefined) return { installed: false, signedIn: false };
      try {
        return { installed: true, signedIn: (await ask(program)).plan };
      } catch {
        return { installed: true, signedIn: false };
      }
    },
    async limits(): Promise<NativeLimits> {
      const program = path();
      if (program === undefined) throw failure("missing", "Antigravity is not installed.");
      return limits(program);
    },
    async models(): Promise<NativeModel[]> {
      const program = path();
      return program === undefined ? [] : modelsOf((await ask(program)).models);
    },
  };
}

export const antigravityClient = createAntigravityClient();
