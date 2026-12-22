import { statSync } from "node:fs";
import { resolve } from "node:path";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { assertWithinRoots, pathFrom } from "./paths.js";
import { bindPath } from "./base-helpers.js";
import { CommandTimeoutError, runExecFile } from "./context-exec.js";
import { gated } from "./context-approval.js";
import { DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS } from "./context-limits.js";
import { truncate } from "./context-text.js";
import type { ToolContext } from "./context-types.js";

export function createBashTool(ctx: ToolContext): Tool {
  const execTimeoutDefault = Math.min(DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS);
  const readableRoots = ctx.readableRoots;
  return tool({
    description:
      "Executes a command via system shell (bash / powershell). Prefer read, search_files, write and edit for files; the shell is for programs, pipelines and builds. " +
      "Before deleting anything, verify exactly what will be removed and that it is what the person asked to remove; never delete unsolicited files. " +
      "If a deletion is destructive or ambiguous, ask the person for textual confirmation first. " +
      "With background=true it spawns detached and returns a session_id for process_manage.",
    inputSchema: zodSchema(
      z.object({
        description: z.string().max(90).optional().describe(
          "What this command does, in 5 to 10 words. The person reads this instead of the command",
        ),
        command: z.string().min(1).max(8000).describe("Full shell command"),
        timeoutMs: z.number().int().positive().max(MAX_EXEC_TIMEOUT_MS).default(execTimeoutDefault),
        cwd: z.string().default(".").describe("Directory relative to DATA_DIR or absolute"),
        background: z.boolean().default(false).describe("Run detached; manage with process_manage"),
      }),
    ),
    execute: async (
      input: { description?: string; command: string; timeoutMs?: number; cwd?: string; background?: boolean },
      options?: { abortSignal?: AbortSignal },
    ) => {
      const command = (input.command ?? "").trim();
      if (command === "") throw new Error("bash requires non-empty command");
      const requested = pathFrom(resolve(ctx.dataDir), input.cwd ?? ".");
      const args = { cwd: requested, background: input.background ?? false, command };
      const path = bindPath(() => {
        const cwd = assertWithinRoots(requested, readableRoots, "readable");
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(`bash cwd is not a directory: ${input.cwd ?? "."}`);
        }
        args.cwd = cwd;
        return cwd;
      });
      return gated(
        "bash",
        ctx,
        args,
        async () => {
          const cwd = path.real();
          if (input.background === true) {
            if (ctx.processes === undefined) throw new Error("background bash requires a process registry");
            const info = ctx.processes.spawn(command, { cwd });
            return {
              session_id: info.session_id,
              status: "running",
              command,
              note: "manage with process_manage (poll/log/wait/kill)",
            };
          }
          const timeoutMs = Math.min(input.timeoutMs ?? execTimeoutDefault, MAX_EXEC_TIMEOUT_MS);
          const isWin = process.platform === "win32";
          const shell = isWin ? "powershell.exe" : "bash";
          const shellArgs = isWin ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
          let out: { stdout: string; stderr: string };
          try {
            // The turn's signal goes to the child, or the cut only stops the harness and
            // the command runs to its limit.
            out = await runExecFile(shell, shellArgs, {
              cwd,
              timeoutMs,
              ...(options?.abortSignal !== undefined ? { signal: options.abortSignal } : {}),
            });
          } catch (err) {
            if (err instanceof CommandTimeoutError) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            if (/ENOENT/i.test(msg)) throw new Error(`system shell missing (${shell}): ${msg}`);
            throw err;
          }
          return {
            shell,
            command,
            stdout: truncate(out.stdout, 50_000),
            stderr: truncate(out.stderr, 50_000),
          };
        },
        { path: path.validate },
      );
    },
  });
}
