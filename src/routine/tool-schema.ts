import { z } from "zod";
import { RoutineNotificationsSchema } from "./notifications-config.js";
import type { Policy } from "../tools/policy.js";
import type { SkillsPath } from "../skills/locate.js";
import type { RoutineExecuteOptions } from "./runner.js";
import type { RoutineSkillConfigReader, RoutineSkillResolver } from "./jobs.js";
import type { RoutineJobRecord } from "./store.js";

/** Late-bound: the toolset needs the tool that calls it, so it is injected after construction. */
export type RoutineExecuteFn = (
  job: { prompt: string; name?: string; title?: string; system?: boolean; sessionId?: string; profile?: string },
  userMessage: string,
  opts?: RoutineExecuteOptions,
) => Promise<string>;

export interface RoutineJobToolDeps {
  status?: () => { name: string; nextRunAt?: string }[];
  dataDir: string;
  recoverSessions?: boolean;
  mainModel?: string;
  getModelError?: (profile?: string) => string | undefined;
  /** Display names of configured model profiles the `profile` field accepts. */
  profileNames?: readonly string[];
  /** Resolves a profile id or display name to the canonical profile id. */
  profileIdFor?: (input: string) => string | undefined;
  /** Model id used by a routine with this profile ("" = default model), for the manual-run message. */
  modelNameFor?: (profile?: string) => string;
  /** Session/agent id for the run's temporal bracket (falls back to "kou"). */
  agentId?: string;
  workdirRoot?: string;
  skillsDir?: SkillsPath;
  readSkill?: RoutineSkillResolver;
  readConfig?: RoutineSkillConfigReader;
  execute?: (job: RoutineJobRecord, userMessage: string, opts?: RoutineExecuteOptions) => Promise<string>;
  /** Notifies the running scheduler after a mutation lands, so the change needs no restart. */
  onChange?: (records: RoutineJobRecord[]) => void | Promise<void>;
  drawWidget?: (title: string, brief: string) => Promise<string | null>;
  now?: () => string;
  /** Policy for authorizing script execution in manual runs. */
  policy?: Policy;
  readableRepairPath?: (path: string) => string;
  appendDreamingJournal?: (summary: string) => Promise<void>;
}

const ScheduleSchema = z.union([
  z.object({ kind: z.literal("interval"), ms: z.number() }),
  z.object({ kind: z.literal("hourly"), minute: z.number() }),
  z.object({ kind: z.literal("daily"), hour: z.number(), minute: z.number() }),
  z.object({ kind: z.literal("weekly"), dayOfWeek: z.number(), hour: z.number(), minute: z.number() }),
  z.object({ kind: z.literal("cron"), expr: z.string().min(1).describe("5-field cron: minute hour day month weekday") }),
  z.object({ kind: z.literal("once"), runAt: z.string().min(1).describe("ISO timestamp; runs once, then completes") }),
  z.object({ kind: z.literal("events") }).describe("Runs only when its notification collector has a case; no clock"),
]);

const SkillsSchema = z.array(z.string().min(1).max(64)).max(20).optional();

const ActionEnum = z.enum([
  "create", "list", "pause", "resume", "run", "delete", "edit",
  "log", "get_state", "clear_state",
  "repair_path", "undo_repair",
]);

/** They rewrite jobs.json under the store's path lock, so two concurrent mutations cannot
 * both load and then overwrite each other. */
export const MUTATING_JOB_ACTIONS: ReadonlySet<string> = new Set([
  "create", "pause", "resume", "delete", "edit",
  "repair_path", "undo_repair",
]);

export const InputSchema = z.object({
  action: ActionEnum.optional(),
  name: z.string().min(1).max(64).optional().describe("Stable ID from list. Omit on create to generate one unless a specific ID is required."),
  title: z.string().trim().min(1).max(96).optional().describe("Short, natural name in the person's language. Set on create or change on edit without changing the ID."),
  schedule: ScheduleSchema.optional(),
  prompt: z.string().min(1).optional(),
  message: z.string().min(1).optional().describe("Text already written for a one-shot; delivered as entered, without a prompt or script"),
  widget: z.object({
    title: z.string().trim().min(1).max(120),
    brief: z.string().trim().min(1).max(60_000).optional().describe("What it shows, written as in the widget tool"),
    code: z.string().min(1).optional().describe("The html that the widget tool returned, instead of a brief"),
    format: z.enum(["html", "svg"]).optional(),
  }).optional().describe("Prepared widget delivered by a one-shot instead of a text message, from a brief or from code"),
  sessionId: z.string().min(1).max(120).optional().describe("Chat session id from sessions that owns this routine's deliveries and journal entries. Required on create; on edit it moves the routine to that session."),
  profile: z.string().min(1).max(64).nullable().optional().describe("Model profile name for this routine's runs. Omit to inherit the bound session's model profile; set to null on edit to clear it."),
  context: z.string().max(2000).optional().describe("Private context accompanying a prepared one-shot delivery."),
  skills: SkillsSchema,
  paused: z.boolean().optional(),
  script: z.string().max(20000).optional().describe("Pre-run shell script; stdout injected as prompt context"),
  noAgent: z.boolean().optional().describe("Script-only: no LLM, stdout delivered verbatim (requires script)"),
  notifications: RoutineNotificationsSchema.nullable().optional().describe("Notification intake for a model-driven routine that runs only on events: a collector script plus the recipe for reading its events. It has no schedule. With runtime \"codemode\" the collector file is a codemode async function body that can call core tools (including the browser except handoff) and external tools, receives the previous cursor as `cursor` and returns the batch; otherwise it runs as a Node script with KOU_NOTIFICATION_CURSOR. Set to null in edit to disable and give it a schedule in the same edit."),
  summary: z.string().min(1).max(2000).optional().describe("State for log or evidence for a path repair"),
  status: z.enum(["success", "failed"]).optional().describe("On log for your own run: whether the task completed or could not be completed"),
  journal: z.boolean().optional().describe("On Dreaming's own log, also submit this summary as an activity report for Journal"),
  oldPath: z.string().min(1).max(1024).optional().describe("Broken absolute file path for repair_path"),
  newPath: z.string().min(1).max(1024).optional().describe("Verified replacement absolute file path for repair_path"),
  expectedUpdatedAt: z.string().optional().describe("The existing routine's updatedAt from list, required for repair_path"),
});

export type Input = z.infer<typeof InputSchema>;

