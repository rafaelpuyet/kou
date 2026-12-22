import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated } from "../context/context-approval.js";
import type { ToolContext } from "../context/context-types.js";
import type { ProcessRegistry } from "./process-registry.js";

const ProcessAction = z.enum(["list", "poll", "log", "wait", "kill", "write", "submit", "close"]);

export function createProcessManageTool(ctx: ToolContext, processes: ProcessRegistry): Tool {
  return tool({
    description:
      "Manages background processes started with bash(background=true). Actions: list (all), poll (status + new output), log (paged full output), wait (block until exit or timeout), kill, write/submit (stdin; submit appends Enter), close (EOF). session_id accepts any unique prefix.",
    inputSchema: zodSchema(
      z.object({
        action: ProcessAction,
        session_id: z.string().optional().describe("Process id (or unique prefix); required except for 'list'"),
        data: z.string().optional().describe("stdin text for write/submit"),
        timeout: z.number().int().positive().max(600).optional().describe("Max seconds for 'wait'"),
        offset: z.number().int().min(0).optional().describe("Log line offset"),
        limit: z.number().int().positive().max(5000).optional().describe("Max log lines"),
      }),
    ),
    execute: async (input) => {
      const prefix = (input.session_id ?? "").trim();
      const data = input.action === "write" || input.action === "submit" ? input.data ?? "" : undefined;
      const args = {
        action: input.action,
        ...(prefix === "" || input.action === "list" ? {} : { session_id: prefix }),
        ...(data === undefined ? {} : { data }),
      };
      return gated("process_manage", ctx, args, async () => {
        const target = prefix === "" || input.action === "list" ? undefined : processes.target(prefix);
        const id = target?.session_id ?? "";
        const needId = (): string => {
          if (id === "") throw new Error(`process_manage: '${input.action}' requires session_id`);
          return id;
        };
        switch (input.action) {
          case "list":
            return { action: "list", processes: processes.list() };
          case "poll": {
            const r = processes.poll(needId());
            return { action: "poll", ...r };
          }
          case "log": {
            const r = processes.log(needId(), input.offset, input.limit);
            return { action: "log", ...r };
          }
          case "wait": {
            const r = await processes.wait(needId(), input.timeout ?? 30);
            return { action: "wait", ...r };
          }
          case "kill":
            return { action: "kill", info: await processes.kill(needId()) };
          case "write":
            return { action: "write", info: processes.write(needId(), data ?? "") };
          case "submit":
            return { action: "submit", info: processes.submit(needId(), data ?? "") };
          case "close":
            return { action: "close", info: processes.close(needId()) };
        }
      });
    },
  });
}
