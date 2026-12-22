import { tool, zodSchema } from "ai";
import type { Tool, ToolSet } from "ai";
import { z } from "zod";
import { gated } from "./context/context.js";
import type { ToolContext } from "./context/context.js";
import { runDelegateTask, type DelegateTaskDeps } from "../subagents/delegate-task.js";

export { gated } from "./context/context.js";
export type { ToolContext, PreApprovalRequest, PreApprover } from "./context/context.js";
export { createBaseTools } from "./base.js";
export { ComputerController, createComputerTool } from "./computer/index.js";

export function createDelegateTaskTool(ctx: ToolContext, deps?: Omit<DelegateTaskDeps, "dataDir">): Tool {
  const profiles = deps?.profileNames ?? [];
  const profileNote = () => profiles.length > 0
    ? ` Model profiles available for the profile field: ${profiles.join(", ")}.`
    : "";
  const description = () =>
      "Manages subagent sessions with their own history. Actions: " +
      "start (launch with prompt and optional context; goal true runs it as a goal), send (new prompt, interrupts current run), " +
      "tail (recent output), list (your own sessions and running state), finish (delete session). " +
      "In a goal session a fresh reviewer checks the final answer against the goal after each run: " +
      "it either approves (the result arrives as finished), returns feedback to the same session to keep working, " +
      "or aborts the goal when a wall stops it. A send in a goal session replaces the whole goal and keeps the history. " +
      "Set profile on start or send to run the subagent with that model profile; omit it on start to inherit this session's profile, or pass an empty string for the default model. " +
      profileNote() +
      "The subagent's final text is its notice. " +
      (deps?.handleTurn === undefined ? "Only the calling routine sees this session. Use tail to read the tagged result. " : "The result arrives after your turn. ") +
      "Recursion, scheduling and talking to the user stay with you.";
  const created = tool({
    get description() {
      return description();
    },
    inputSchema: zodSchema(
      z.object({
        action: z.enum(["start", "send", "tail", "list", "finish"]).describe("What to do"),
        prompt: z.string().min(1).max(10_000).optional().describe("Prompt for start; in a goal session it is the goal. Also the new prompt or goal for send"),
        goal: z.boolean().optional().describe("start only: true runs the session in goal mode (the prompt is the goal, checked by a reviewer until approved or aborted). Default false"),
        context: z.string().max(10_000).optional().describe("Context for start"),
        name: z.string().max(64).optional().describe("Optional session name"),
        sessionId: z.string().optional().describe("Session id for send/tail/finish"),
        profile: z.string().max(64).optional().describe("start/send: model profile name for the subagent (see description for available profiles). Omit on start to inherit this session's profile; empty string uses the default model"),
      }),
    ),
    execute: async (input: {
      action: string;
      prompt?: string;
      goal?: boolean;
      context?: string;
      name?: string;
      sessionId?: string;
      profile?: string;
    }) =>
      gated("delegate_task", ctx, input, async () => {
        const result = await runDelegateTask(input.action, input as Record<string, unknown>, { ...deps, dataDir: ctx.dataDir });
        return result;
      }),
  });
  return created;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(name: string, t: Tool): void {
    if (this.tools.has(name)) throw new Error(`duplicate tool: ${name}`);
    this.tools.set(name, t);
  }

  registerAll(all: Record<string, Tool>): void {
    for (const [name, t] of Object.entries(all)) this.register(name, t);
  }

  /** Removes a registered tool by name. */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Removes all tools whose name starts with the prefix. */
  unregisterPrefix(prefix: string): number {
    let removed = 0;
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) {
        this.tools.delete(name);
        removed += 1;
      }
    }
    return removed;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): string[] {
    return [...this.tools.keys()];
  }

  toToolSet(names?: string[]): ToolSet {
    const out: ToolSet = {};
    const wanted = names ?? this.list();
    for (const name of wanted) {
      const t = this.tools.get(name);
      if (!t) throw new Error(`unknown tool: ${name}`);
      out[name] = t;
    }
    return out;
  }
}
