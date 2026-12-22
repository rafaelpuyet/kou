import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated, truncate } from "../context/context.js";
import type { ToolContext } from "../context/context.js";
import { CODEMODE_MAX_OUTPUT_CHARS, CODEMODE_TOOL_NAME } from "./constants.js";
import { describeCatalog, describeError, listCatalog } from "./catalog.js";
import type { CodemodeInput } from "./catalog.js";
import { runInWorker } from "./worker-runner.js";
import type { CodemodeOptions } from "./worker-runner.js";

export type { CodemodeOptions } from "./worker-runner.js";

const CODEMODE_DESCRIPTION =
  "Runs JavaScript in an isolated sandbox to discover, chain, filter and combine external tools (MCP servers and local scripts). " +
  "External tools are not native: use `list` to see servers and their tools (optional `server`, `query`, `limit`, `offset`), " +
  "`describe` to read input and output schemas for chosen tools (`tools: [\"server.tool\"]` or a server name), " +
  "and `run` to execute code. `run` takes the body of an async function: call external tools as `await tools.<server>.<tool>(args)`, " +
  "call available core tools as `await tools.<name>(args)` (including the browser, except its `handoff` action), log with `log(...)` or `console.log(...)`, and `return` a JSON-serializable result. " +
  "The sandbox has a fixed 60-second limit and is not for long jobs; use bash and process_manage for those.";

export interface CodemodeValueResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: string;
}

/** Runs a script body in the codemode sandbox and returns its parsed JSON result. Used by
 *  notification collectors with the `codemode` runtime; the model-facing tool keeps its
 *  truncation and spill formatting in `runInSandbox`. */
export async function runCodemodeValue(
  ctx: ToolContext,
  options: CodemodeOptions,
  code: string,
  turnSignal: AbortSignal | undefined,
): Promise<CodemodeValueResult> {
  const { outcome, logs } = await runInWorker(ctx, options, code, turnSignal);
  const logField = logs === "" ? {} : { logs };
  if (!outcome.ok) {
    return { ok: false, error: outcome.error ?? "codemode failed", ...logField };
  }
  try {
    return { ok: true, value: JSON.parse(outcome.resultJson ?? "null") as unknown, ...logField };
  } catch (err) {
    return { ok: false, error: `codemode result is not valid JSON: ${describeError(err)}`, ...logField };
  }
}

async function runInSandbox(
  ctx: ToolContext,
  options: CodemodeOptions,
  code: string,
  turnSignal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const { outcome, logs } = await runInWorker(ctx, options, code, turnSignal);
  const logField = logs === "" ? {} : { logs };
  if (!outcome.ok) {
    return { ok: false, error: outcome.error ?? "codemode failed", ...logField };
  }
  const resultJson = outcome.resultJson ?? "null";
  if (resultJson.length <= CODEMODE_MAX_OUTPUT_CHARS) {
    return { ok: true, output: resultJson, ...logField };
  }
  const spillDir = join(ctx.dataDir, "scratch", "codemode");
  await mkdir(spillDir, { recursive: true });
  const spillPath = join(spillDir, `output-${Date.now()}-${randomBytes(4).toString("hex")}.json`);
  await writeFile(spillPath, resultJson, "utf-8");
  return {
    ok: true,
    output: `${truncate(resultJson, CODEMODE_MAX_OUTPUT_CHARS)}\n[full output saved to ${spillPath}]`,
    truncated: true,
    spillPath,
    ...logField,
  };
}

export function createCodemodeTool(ctx: ToolContext, options: CodemodeOptions): Tool {
  return tool({
    description: CODEMODE_DESCRIPTION,
    inputSchema: zodSchema(
      z.object({
        action: z.enum(["list", "describe", "run"]).describe("What to do"),
        server: z.string().optional().describe("list: only tools of this normalized server name"),
        query: z.string().optional().describe("list: keyword filter over server, tool names and descriptions"),
        limit: z.number().int().min(1).max(100).optional().describe("list: maximum tools to return (default 50)"),
        offset: z.number().int().min(0).optional().describe("list: tools to skip (default 0)"),
        tools: z
          .array(z.string())
          .min(1)
          .max(50)
          .optional()
          .describe('describe: names like "server.tool", or a server name for all its tools'),
        code: z
          .string()
          .min(1)
          .max(200_000)
          .optional()
          .describe("run: async function body; await tools.<server>.<tool>(args) or tools.<core>(args), return the JSON result"),
      }),
    ),
    execute: async (input: CodemodeInput, runOptions?: { abortSignal?: AbortSignal }) =>
      gated(CODEMODE_TOOL_NAME, ctx, input, async () => {
        if (input.action === "list") return listCatalog(options.catalog(), input);
        if (input.action === "describe") return describeCatalog(options.catalog(), input.tools);
        if (input.action === "run") {
          if (typeof input.code !== "string" || input.code.trim() === "") {
            throw new Error("run requires code");
          }
          return runInSandbox(ctx, options, input.code, runOptions?.abortSignal);
        }
        throw new Error(`unknown action: ${String(input.action)}`);
      }),
  } as never) as unknown as Tool;
}
