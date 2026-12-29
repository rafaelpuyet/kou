// Runs the Claude Code installed on this machine, unmodified and with the plan the person signed in with.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { APICallError } from "@ai-sdk/provider";
import { childEnv } from "../../tools/context/context-env.js";
import { ClaudeStream } from "./claude-stream.js";
import { claudeTurns, splitTurns, transcriptOf } from "./claude-history.js";
import { nativeError, type NativeClient, type NativeLimits, type NativeModel, type NativeRequest, type NativeSession, type NativeStatus } from "./client.js";
import { findProgram, privateFolder, startProgram, stopProgram } from "./process.js";
import { clientToolName, serveTools, type ToolServer } from "./tool-server.js";

const TOKEN_VARIABLE = "KOU_TOOLS_TOKEN";
const STATUS_TIMEOUT_MS = 15_000;
const LEVELS = ["low", "medium", "high", "xhigh"];
const MODELS: NativeModel[] = ["opus", "sonnet", "haiku", "fable"].map((id) => ({ id, context: 1_000_000, images: true, reasoningLevels: LEVELS }));

/** What the client needs from this machine besides the usual minimum. */
const KEPT = ["CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const SETTINGS = {
  // The harness summarizes, retries and updates; the client only thinks.
  DISABLE_AUTO_COMPACT: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  // A path written with @ would be read by the client itself, past the permissions of the harness.
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  // The client puts these notes behind the newest message, so the earlier conversation would never match its cache.
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1",
  // Every tool is shown whole and waits for as long as its approval takes.
  ENABLE_TOOL_SEARCH: "false",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "1000000",
  MAX_MCP_OUTPUT_TOKENS: "1000000",
  MCP_TOOL_TIMEOUT: "100000000",
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
};

export interface ClaudeOptions {
  program?: () => string | undefined;
  /** Added last to the environment of the client. */
  env?: Record<string, string>;
}

/** An inherited key or address would take the place of the plan. */
function clientEnv(extra: Record<string, string> = {}): Record<string, string> {
  const base = Object.entries(childEnv()).filter(([name]) => !/^(ANTHROPIC|CLAUDE)/i.test(name));
  const kept = KEPT.flatMap((name) => process.env[name] ? [[name, process.env[name]] as [string, string]] : []);
  return { ...Object.fromEntries([...base, ...kept]), ...SETTINGS, ...extra };
}

function start(request: NativeRequest, options: ClaudeOptions): NativeSession {
  const stream = new ClaudeStream();
  let child: ChildProcessWithoutNullStreams | undefined;
  let tools: ToolServer | undefined;
  let files: string | undefined;
  let closed = false;

  const removeFiles = (): void => {
    if (files !== undefined) void rm(files, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    stream.fail(nativeError("claude", "failed", "The Claude session was closed."));
    tools?.close();
    if (child === undefined || child.exitCode !== null) removeFiles();
    else stopProgram(child);
  };

  const launch = async (): Promise<void> => {
    const program = (options.program ?? (() => findProgram("claude")))();
    if (program === undefined) throw nativeError("claude", "missing", "Claude Code is not installed on this computer.");
    tools = request.tools.length > 0 ? await serveTools(request.tools) : undefined;
    if (closed) { tools?.close(); return; }
    const base = privateFolder("claude");
    const cwd = join(base, "work");
    mkdirSync(cwd, { recursive: true });
    files = mkdtempSync(join(base, "run-"));
    const { past, now } = splitTurns(claudeTurns(request.messages, tools === undefined ? undefined : clientToolName));
    const args = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--no-session-persistence", "--setting-sources", "", "--disable-slash-commands", "--strict-mcp-config", "--tools", "",
      "--model", request.model,
    ];
    const systemFile = join(files, "system.txt");
    writeFileSync(systemFile, request.system.trim() === "" ? "Answer the user." : request.system, { mode: 0o600 });
    args.push("--system-prompt-file", systemFile);
    if (past.length > 0) {
      const transcript = join(files, "history.jsonl");
      writeFileSync(transcript, transcriptOf(past, { sessionId: randomUUID(), cwd, model: request.model, version: "2.1.358" }), { mode: 0o600 });
      args.push("--resume", transcript);
    }
    if (tools !== undefined) args.push("--mcp-config", tools.config(TOKEN_VARIABLE), "--allowedTools", "mcp__kou");
    const { reasoning } = request;
    if (reasoning !== undefined && reasoning !== "provider-default") {
      args.push("--effort", LEVELS.includes(reasoning) ? reasoning : "low");
    }
    child = startProgram(program, args, { cwd, env: clientEnv({
      ...(tools !== undefined ? { [TOKEN_VARIABLE]: tools.token } : {}),
      ...(reasoning === "none" ? { MAX_THINKING_TOKENS: "0" } : {}),
      ...options.env,
    }) });
    child.once("error", () => {
      stream.fail(nativeError("claude", "failed", "Claude Code could not be started."));
      removeFiles();
    });
    child.once("close", () => {
      stream.fail(nativeError("claude", "failed", "Claude Code ended before finishing its answer."));
      removeFiles();
    });
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => stream.write(chunk));
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: now } })}\n`);
  };
  stream.nameOf = (name) => tools?.nameOf(name) ?? name;
  launch().catch((error: unknown) => {
    stream.fail((error as APICallError).statusCode !== undefined ? error as Error : nativeError("claude", "failed", "Claude Code could not be prepared."));
    removeFiles();
  });
  return { read: () => stream.read(), answer: (results) => tools?.answer(results), close };
}

async function ask(program: string, args: string[], options: ClaudeOptions, question = ""): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = startProgram(program, args, { cwd: privateFolder("claude"), env: clientEnv(options.env) });
    let out = "";
    const timer = setTimeout(() => stopProgram(child), STATUS_TIMEOUT_MS);
    const done = (value: string | undefined): void => { clearTimeout(timer); resolve(value); };
    child.stdin.on("error", () => undefined).end(question);
    child.stderr.resume();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.once("error", () => done(undefined));
    child.once("close", (code) => done(code === 0 ? out : undefined));
  });
}

async function status(options: ClaudeOptions): Promise<NativeStatus> {
  const program = (options.program ?? (() => findProgram("claude")))();
  if (program === undefined) return { installed: false, signedIn: false };
  try {
    const [version, account] = await Promise.all([ask(program, ["--version"], options), ask(program, ["auth", "status"], options)]);
    const found = /\d+\.\d+\.\d+/.exec(version ?? "")?.[0];
    const { loggedIn, authMethod } = JSON.parse(account ?? "{}") as { loggedIn?: unknown; authMethod?: unknown };
    return {
      installed: version !== undefined,
      signedIn: loggedIn === true && authMethod === "claude.ai",
      ...(found !== undefined ? { version: found } : {}),
    };
  } catch {
    return { installed: true, signedIn: false };
  }
}

const WINDOWS = [["five_hour", 300], ["seven_day", 10_080], ["seven_day_opus", 10_080, "Opus"], ["seven_day_sonnet", 10_080, "Sonnet"]] as const;

async function limits(options: ClaudeOptions): Promise<NativeLimits> {
  const program = (options.program ?? (() => findProgram("claude")))();
  const out = program === undefined ? undefined : await ask(program, [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", "",
  ], options, `${JSON.stringify({ type: "control_request", request_id: "limits", request: { subtype: "get_usage", skip_behaviors: true } })}\n`);
  const line = out?.split("\n").find((text) => text.includes('"control_response"'));
  const said = (JSON.parse(line ?? "{}") as { response?: { response?: {
    subscription_type?: string | null; rate_limits?: Record<string, { utilization?: number; resets_at?: string | null } | null>;
  } } }).response?.response;
  if (said?.rate_limits === undefined) throw nativeError("claude", "failed", "Claude Code did not say how much of the plan is left.");
  const { rate_limits: rates, subscription_type: plan } = said;
  return {
    ...(plan ? { plan } : {}),
    windows: WINDOWS.flatMap(([key, minutes, name]) => {
      const { utilization, resets_at: resetsAt } = rates[key] ?? {};
      return utilization === undefined ? [] : [{ minutes, usedPercent: utilization, ...(name ? { name } : {}), ...(resetsAt ? { resetsAt } : {}) }];
    }),
  };
}

export function createClaudeClient(options: ClaudeOptions = {}): NativeClient {
  return {
    id: "claude",
    label: "Claude",
    start: (request) => start(request, options),
    status: () => status(options),
    models: async () => MODELS,
    limits: () => limits(options),
  };
}

export const claudeClient = createClaudeClient();
