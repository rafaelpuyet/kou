import { zodSchema, type Tool } from "ai";
import { z } from "zod";
import type { ModelCapabilities } from "../llm/provider.js";
import type { PreApprover } from "../tools/context/context.js";
import type { GoalReviewFn } from "./goal.js";
import type { AgentSession } from "./sessions.js";
import type { SubagentOutcome } from "./pool.js";

const DELEGATE_TASK_EXCLUDED_TOOL_NAMES: readonly string[] = [
  "delegate_task", "spawn", "spawn_subagent", "message_user",
  "send_message", "wait_for_responses", "clarify", "react_to_message", "call",
  "widget", "speak",
] as const;
const EXCLUDED = new Set<string>(DELEGATE_TASK_EXCLUDED_TOOL_NAMES);

export const DELEGATE_TASK_MAX_GOAL_CHARS = 10_000;
export const DELEGATE_TASK_MAX_CONTEXT_CHARS = 10_000;
export const DELEGATE_TASK_DEFAULT_MAX_OUTPUT_CHARS = 4_000;
export const DELEGATE_TASK_MAX_SESSIONS = 10;
export const DELEGATION_SYSTEM = `# Your session as a subagent

This session is yours and keeps its history. The text you finish with is the notice that the run that sent you receives, so a conclusion, a question that only it can settle or a failure all go there in plain words.

What you change is shared with everybody else. Others may be working at the same time, so stay within the part you were given and respect what you find changed. If somebody already achieved the result, that is your answer. Changes to routines are proposed in your answer, and a step that needs an approval is returned saying which step it is and what decision it needs.

A new message in this session continues the same work. Read it over what you already did, keep what still holds and drop what it replaces. If it interrupted an action halfway, look at how it ended up before repeating it. When a reviewer sends the work back, its feedback says what is missing, and the rest stays as it was.`;

function inspectRoutines(source: Tool): Tool {
  return {
    description: "Inspect nextRunAt with list. Use get_state by name for recent results and progress. Report proposed changes to your parent.",
    inputSchema: zodSchema(z.object({ action: z.enum(["list", "get_state"]), name: z.string().optional() })),
    execute: (input, options) => {
      const { action, name } = input as { action?: string; name?: string };
      if ((action !== "list" && action !== "get_state") || !source.execute) {
        return { error: "Only list and get_state are available. Return the proposed change to your parent." };
      }
      return source.execute({ action, name }, options);
    },
  };
}

export function filterDelegateTaskTools(
  active: Record<string, Tool> | undefined,
  allowed?: string[],
): Record<string, Tool> {
  const allow = allowed ? new Set(allowed.map((s) => s.trim()).filter(Boolean)) : null;
  const out: Record<string, Tool> = {};
  for (const [name, t] of Object.entries(active ?? {})) {
    if (EXCLUDED.has(name)) continue;
    if (allow && !allow.has(name)) continue;
    out[name] = name === "routine" ? inspectRoutines(t) : t;
  }
  return out;
}

export type DelegateTaskForkFn = (...args: any[]) => Promise<{ text?: string }>;

export interface DelegateTaskDeps {
  dataDir: string;
  activeTools?: Record<string, Tool>;
  forkFn?: (...args: any[]) => Promise<{ text?: string }>;
  buildSystem?: (toolNames: readonly string[], profile?: string) => Promise<string>;
  /** Names of configured model profiles the `profile` input accepts. */
  profileNames?: readonly string[];
  /** Resolves an id or display name to the canonical profile id. */
  resolveProfileId?: (input: string) => string | undefined;
  /** Input modalities for a worker's session profile ("" = default model). */
  capabilitiesFor?: (profile?: string) => ModelCapabilities | undefined;
  abortSignal?: AbortSignal;
  profileAgentId?: string;
  onResult?: (outcome: SubagentOutcome, at: string | undefined, sessionId: string) => Promise<void>;
  handleTurn?: (text: string, ctx: any) => Promise<{ text: string; messages?: any[]; outputTokens?: number }>;
  /** Per-run approver bound to the owning chat session. */
  approverFor?: (sessionId: string, signal?: AbortSignal) => PreApprover | undefined;
  /** Reviewer for goal sessions. Without it, a goal session behaves like a normal one. */
  review?: GoalReviewFn;
  /** Called whenever the set of running subagents changes. */
  onActiveChange?: (active: Array<{ id: string; name: string; sessionId: string }>) => void;
}

export interface DelegateTaskResult {
  action: string;
  id?: string;
  text?: string;
  sessions?: Array<Omit<AgentSession, "state"> & { state: AgentSession["state"] | "running" }>;
  error?: string;
}

// --- Run one worker round in a session (no delivery) ---

export function parseProfile(deps: DelegateTaskDeps, raw: unknown): { profile?: string; error?: string } {
  if (typeof raw !== "string") return { error: "profile must be a string" };
  const profile = raw.trim();
  if (profile === "") return {};
  const resolved = deps.resolveProfileId === undefined ? undefined : deps.resolveProfileId(profile);
  if (resolved !== undefined) return { profile: resolved };
  if (deps.resolveProfileId === undefined) {
    if (deps.profileNames !== undefined && !deps.profileNames.includes(profile)) {
      return { error: `unknown model profile "${profile}". available: ${deps.profileNames.join(", ") || "(none)"}` };
    }
    return { profile };
  }
  return {
    error: `unknown model profile "${profile}". available: ${deps.profileNames?.join(", ") || "(none)"}`,
  };
}
