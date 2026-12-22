import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Tool } from "ai";
import { gated, withoutUntrustedMarking } from "../context/context.js";
import type { ToolContext } from "../context/context.js";
import { snapshotRunScope } from "../run-scope.js";
import { pausableLimit, runBoundCall } from "../../llm/loop-bounds.js";
import {
  CODEMODE_CORE_TOOL_NAMES,
  CODEMODE_MAX_CONCURRENCY,
  CODEMODE_MAX_LOGS_CHARS,
  CODEMODE_MAX_RESULT_BYTES,
  CODEMODE_MEMORY_LIMIT_BYTES,
  CODEMODE_STACK_LIMIT_BYTES,
  CODEMODE_TIMEOUT_MS,
} from "./constants.js";
import type { McpCatalogEntry } from "../../mcp/tools.js";
import type { CodemodeHostMessage, CodemodeWorkerInput, CodemodeWorkerMessage } from "./protocol.js";
import { describeError, formatValidationError } from "./catalog.js";

export interface CodemodeOptions {
  /** Snapshot of the external tools visible in this scope (already normalized). */
  catalog: () => McpCatalogEntry[];
  /** Tools available to this scope; only the codemode core allowlist is exposed inside `run`. */
  coreTools: () => Record<string, Tool>;
  /** Test seam only: production always uses the fixed 60 s limit. */
  timeoutMs?: number;
}

export interface RawOutcome {
  ok: boolean;
  resultJson?: string;
  error?: string;
  timeout?: boolean;
  aborted?: boolean;
}

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  (err as { code?: string }).code = "ABORT_ERR";
  return err;
}

function resolveWorkerPath(): URL {
  const compiled = new URL("./worker.js", import.meta.url);
  if (existsSync(fileURLToPath(compiled))) return compiled;
  return new URL("./worker.ts", import.meta.url);
}

/** A `.ts` worker needs the tsx loader. Node resolves a bare `--import tsx` from the
 * process cwd, which can be any directory, so pin it to the resolved module URL. */
function workerExecArgv(workerPath: URL): string[] | undefined {
  if (!workerPath.pathname.endsWith(".ts")) return undefined;
  try {
    return ["--import", import.meta.resolve("tsx")];
  } catch {
    return undefined;
  }
}

function joinLogs(lines: string[], truncated: boolean): string {
  const body = lines.join("\n");
  return truncated ? `${body}\n[logs truncated]` : body;
}

/** Browser actions are available inside `run` except the human handoff: a sandbox script
 *  cannot pause a run waiting for the person. */
function scopedCoreTool(name: string, target: Tool): Tool {
  if (name !== "browser") return target;
  const execute = (target as unknown as { execute?: (input: unknown, opts: unknown) => Promise<unknown> }).execute;
  if (typeof execute !== "function") return target;
  return {
    ...target,
    execute: (input: unknown, opts: unknown) => {
      if ((input as { action?: string } | null | undefined)?.action === "handoff") {
        throw new Error("browser handoff is not available inside codemode");
      }
      return execute(input, opts);
    },
  } as unknown as Tool;
}

export async function runInWorker(
  ctx: ToolContext,
  options: CodemodeOptions,
  code: string,
  turnSignal: AbortSignal | undefined,
): Promise<{ outcome: RawOutcome; logs: string }> {
  const entries = options.catalog();
  const available = options.coreTools();
  const allowedCore: Record<string, Tool> = {};
  const coreNames: string[] = [];
  for (const name of CODEMODE_CORE_TOOL_NAMES) {
    const target = available[name];
    if (target !== undefined) {
      allowedCore[name] = scopedCoreTool(name, target);
      coreNames.push(name);
    }
  }
  const servers: Record<string, string[]> = {};
  for (const entry of entries) {
    const list = servers[entry.server] ?? [];
    list.push(entry.tool);
    servers[entry.server] = list;
  }
  const entryByKey = new Map(entries.map((entry) => [`${entry.server}.${entry.tool}`, entry]));
  const timeoutMs = options.timeoutMs ?? CODEMODE_TIMEOUT_MS;
  const timeoutMessage = `codemode run exceeded its ${Math.round(timeoutMs / 1000)} s limit. Use bash and process_manage for long-running work.`;
  const inScope = snapshotRunScope();
  const controller = new AbortController();
  const workerInput: CodemodeWorkerInput = {
    code,
    manifest: { core: coreNames, servers },
    memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
    stackLimitBytes: CODEMODE_STACK_LIMIT_BYTES,
    timeoutMs,
  };
  const workerPath = resolveWorkerPath();
  const execArgv = workerExecArgv(workerPath);
  const worker = new Worker(workerPath, {
    workerData: workerInput,
    ...(execArgv !== undefined ? { execArgv } : {}),
  });

  const { outcome, logs } = await new Promise<{ outcome: RawOutcome; logs: string }>((resolve) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    const logsLines: string[] = [];
    let logChars = 0;
    let logsTruncated = false;
    const queue: Array<() => void> = [];
    let active = 0;

    const pushLog = (line: string): void => {
      if (logsTruncated) return;
      const remaining = CODEMODE_MAX_LOGS_CHARS - logChars;
      if (remaining <= 0) {
        logsTruncated = true;
        return;
      }
      const text = line.length > remaining ? line.slice(0, remaining) : line;
      logsLines.push(text);
      logChars += text.length + 1;
      if (text.length < line.length || logChars >= CODEMODE_MAX_LOGS_CHARS) logsTruncated = true;
    };

    function finish(result: RawOutcome): void {
      if (settled) return;
      settled = true;
      limit.clear();
      if (turnSignal !== undefined && onAbort !== undefined) {
        turnSignal.removeEventListener("abort", onAbort);
      }
      queue.length = 0;
      if (!result.ok) controller.abort();
      void worker.terminate().catch(() => undefined);
      resolve({ outcome: result, logs: joinLogs(logsLines, logsTruncated) });
    }

    function pumpQueue(): void {
      while (!settled && active < CODEMODE_MAX_CONCURRENCY && queue.length > 0) {
        const start = queue.shift()!;
        active += 1;
        start();
      }
    }

    const executeRequest = async (
      requestText: string,
    ): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
      let request: { kind?: string; name?: string; server?: string; tool?: string; args?: unknown };
      try {
        request = JSON.parse(requestText) as typeof request;
      } catch {
        return { ok: false, error: "codemode host call was not valid JSON" };
      }
      if (request === null || typeof request !== "object") {
        return { ok: false, error: "codemode host call was not an object" };
      }
      const args = Array.isArray(request.args) ? request.args : [];
      if (request.kind === "core") {
        const name = typeof request.name === "string" ? request.name : "";
        if (!coreNames.includes(name)) {
          return { ok: false, error: `Tool "${name}" is not available inside codemode in this scope.` };
        }
        const target = allowedCore[name]!;
        if (args.length > 1) {
          return { ok: false, error: `Call tools.${name} with one object argument, e.g. tools.${name}({ ... }).` };
        }
        let input: unknown = args.length === 0 ? {} : args[0];
        const schema = (target as unknown as { inputSchema?: { validate?: (value: unknown) => unknown } }).inputSchema;
        if (schema !== undefined && typeof schema.validate === "function") {
          const validation = (await schema.validate(input)) as { success?: boolean; value?: unknown; error?: unknown } | null;
          if (validation !== null && typeof validation === "object" && validation.success === false) {
            return { ok: false, error: `Invalid arguments for tools.${name}: ${formatValidationError(validation.error)}` };
          }
          if (validation !== null && typeof validation === "object" && validation.success === true && "value" in validation) {
            input = validation.value;
          }
        }
        const execute = (target as unknown as { execute?: (value: unknown, opts: unknown) => Promise<unknown> }).execute;
        if (typeof execute !== "function") {
          return { ok: false, error: `Tool "${name}" cannot run inside codemode.` };
        }
        const value = await inScope(() =>
          withoutUntrustedMarking(() => execute(input, { abortSignal: controller.signal })),
        );
        return { ok: true, value };
      }
      if (request.kind === "mcp") {
        const server = typeof request.server === "string" ? request.server : "";
        const toolName = typeof request.tool === "string" ? request.tool : "";
        const key = `${server}.${toolName}`;
        const entry = entryByKey.get(key);
        if (entry === undefined) {
          return { ok: false, error: `Unknown external tool "${key}". Use codemode list and describe to see available tools.` };
        }
        if (args.length > 1) return { ok: false, error: `Call tools.${key} with one object argument.` };
        const input = args.length === 0 ? {} : args[0];
        if (input === null || typeof input !== "object" || Array.isArray(input)) {
          return { ok: false, error: `Arguments for tools.${key} must be a JSON object.` };
        }
        const value = await inScope(() =>
          withoutUntrustedMarking(() =>
            gated("mcp", ctx, { server: entry.originalServer, tool: entry.originalTool, toolKey: entry.name, readOnly: entry.readOnly }, async () => {
              return entry.call(input as Record<string, unknown>, { abortSignal: controller.signal });
            }),
          ),
        );
        return { ok: true, value };
      }
      return { ok: false, error: "Unknown codemode host call" };
    };

    const runHostCall = (id: number, request: string): void => {
      queue.push(() => {
        void (async () => {
          if (settled) {
            active -= 1;
            pumpQueue();
            return;
          }
          let response: { ok: boolean; value?: unknown; error?: string };
          try {
            response = await runBoundCall(boundCall, () => executeRequest(request));
          } catch (err) {
            response = { ok: false, error: describeError(err) };
          }
          if (!settled) {
            let json: string;
            try {
              json = JSON.stringify(response) ?? JSON.stringify({ ok: false, error: "Tool returned no JSON value" });
            } catch (err) {
              json = JSON.stringify({
                ok: false,
                error: `Tool result is not JSON-serializable: ${describeError(err)}`,
              });
            }
            const bytes = Buffer.byteLength(json, "utf8");
            if (bytes > CODEMODE_MAX_RESULT_BYTES) {
              json = JSON.stringify({
                ok: false,
                error: `Tool result is too large (${bytes} bytes > ${CODEMODE_MAX_RESULT_BYTES} bytes). Request less data or narrow the query.`,
              });
            }
            worker.postMessage({ type: "hostResult", id, json, pausedMs: limit.pausedMs() } satisfies CodemodeHostMessage);
          }
          active -= 1;
          pumpQueue();
        })();
      });
      pumpQueue();
    };

    // The deadline starts when the worker is created, so a worker that never reports ready
    // still times out instead of hanging the call forever.
    const limit = pausableLimit(timeoutMs, () => {
      finish({ ok: false, timeout: true, error: timeoutMessage });
    });
    const boundCall = { signal: controller.signal, untimed: limit.untimed };

    worker.on("message", (message: CodemodeWorkerMessage) => {
      if (message.type === "ready") {
        return;
      }
      if (message.type === "hostCall") {
        runHostCall(message.id, message.request);
        return;
      }
      if (message.type === "log") {
        pushLog(message.line);
        return;
      }
      if (message.type === "done") {
        if (message.ok) finish({ ok: true, resultJson: message.resultJson });
        else if (message.timeout === true) finish({ ok: false, timeout: true, error: timeoutMessage });
        else finish({ ok: false, error: message.error ?? "codemode failed" });
      }
    });
    worker.on("error", (err) => finish({ ok: false, error: describeError(err) }));
    worker.on("exit", (exitCode) => {
      if (!settled) finish({ ok: false, error: `codemode worker exited with code ${exitCode}` });
    });

    onAbort = () => {
      finish({ ok: false, aborted: true, error: "The operation was aborted" });
    };
    if (turnSignal !== undefined) {
      if (turnSignal.aborted) onAbort();
      else turnSignal.addEventListener("abort", onAbort, { once: true });
    }
  });

  if (outcome.aborted === true) throw abortError();
  return { outcome, logs };
}
