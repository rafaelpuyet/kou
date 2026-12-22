import { z } from "zod";

const ScriptPath = z.string().min(1).max(256).refine(
  (path) => path.endsWith(".mjs") && path.split("/").every((part) =>
    /^[A-Za-z0-9_. -]+$/.test(part) && part.trim() === part && !part.endsWith(".")),
  "Provide a relative .mjs path inside the profile data directory using forward slashes.",
);

export const RoutineNotificationsSchema = z.object({
  scriptPath: ScriptPath.describe("Relative .mjs collector path inside the profile data directory; with runtime \"codemode\" the file holds the body of an async function"),
  runtime: z.enum(["node", "codemode"]).optional().describe("Collector runtime: node runs the file as a Node script (default); codemode runs it as a codemode async function body that can call core tools (including browser except handoff) and external tools, receives the previous cursor as `cursor`, and returns { cursor?, events }"),
  intervalMs: z.number().int().min(1000).describe("Collection interval in milliseconds, independent of the routine schedule (at least one second)"),
  prompt: z.string().trim().min(1).max(8000).describe("Recipe for reading the collected events: which fields to use, how to order them, what to summarize and what to keep whole"),
  target: z.enum(["isolated", "session"]).optional().describe("Where a closed case is dispatched: \"isolated\" (default) opens a routine run, while \"session\" queues a named internal notice directly in the routine's bound chat session without a routine model run"),
  cooldownMs: z.number().int().min(1000).optional().describe("Quiet window per group before its turn starts; at least twice intervalMs so the collector sees another event before closing"),
  maxWaitMs: z.number().int().min(1000).optional().describe("Longest a group waits from its first event; needs cooldownMs and cannot be shorter than it"),
}).superRefine((value, ctx) => {
  if (value.maxWaitMs !== undefined && value.cooldownMs === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["maxWaitMs"],
      message: "maxWaitMs needs cooldownMs: without a cooldown each event dispatches on its own.",
    });
    return;
  }
  if (value.cooldownMs === undefined) return;
  if (value.intervalMs * 2 > value.cooldownMs) {
    ctx.addIssue({
      code: "custom",
      path: ["cooldownMs"],
      message: `cooldownMs must be at least twice intervalMs (${value.intervalMs * 2} ms) so the collector sees another event before closing the window.`,
    });
  }
  if (value.maxWaitMs !== undefined && value.maxWaitMs < value.cooldownMs) {
    ctx.addIssue({
      code: "custom",
      path: ["maxWaitMs"],
      message: "maxWaitMs cannot be shorter than cooldownMs.",
    });
  }
});

export type RoutineNotifications = z.infer<typeof RoutineNotificationsSchema>;
