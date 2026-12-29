import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { randomUUID } from "node:crypto";
import { routineTitle } from "./title.js";
import { redact } from "../logger.js";
import { oneLine } from "../text.js";
import { isValidRoutineName, routineSkillResolver, defineRoutineJob, preflightRoutineSkills } from "./jobs.js";
import type { RoutineJobDef, RoutineSkillResolver } from "./jobs.js";
import { listSessions } from "../session/index.js";
import { loadRoutineJobs, saveRoutineJobs, routineJobsFile } from "./store.js";
import { loadState, logState, clearState, deleteState } from "./state.js";
import type { RoutineJobRecord } from "./store.js";
import { withPathLock } from "../atomic.js";
import { recentResults } from "./executions.js";
import { undoRoutinePathRepair } from "./path-repair.js";
import { currentRunScope } from "../tools/run-scope.js";
import { activeRoutineSession } from "./sessions.js";
import { InputSchema, MUTATING_JOB_ACTIONS, type Input, type RoutineJobToolDeps } from "./tool-schema.js";
import { isDreamingRun, errorMessage, resolveRoutineSession, systemRoutineRejection, assertPromptUsable, repairPathFromInput } from "./tool-helpers.js";
import { OWN_CARD, viewFormat } from "../view/rules.js";
import { runManualRoutine } from "./manual-run.js";

export type { RoutineExecuteFn, RoutineJobToolDeps } from "./tool-schema.js";
export type { ManualRoutineRunResult } from "./manual-run.js";
export { runManualRoutine } from "./manual-run.js";

type RoutineView = NonNullable<RoutineJobRecord["view"]>;

/** Drawn before the jobs are locked: it takes as long as the model does. */
async function preparedWidget(widget: Input["widget"], draw: RoutineJobToolDeps["drawWidget"]): Promise<RoutineView | undefined | null> {
  if (widget === undefined) return undefined;
  const drawn = widget.code === undefined && widget.brief !== undefined ? await draw?.(widget.title, widget.brief) : undefined;
  const code = widget.code ?? (drawn == null ? undefined : OWN_CARD + drawn);
  return code === undefined ? null : { title: widget.title, code, format: widget.format ?? viewFormat(drawn ?? code) };
}

export function createRoutineJobTool(deps: RoutineJobToolDeps): Tool {
  const executeInner = async (request: Omit<Input, "widget"> & { widget?: RoutineView | undefined }) => {
      const { widget, ...input } = request;
      const action = input.action ?? "list";
      const title = oneLine(input.title);
      if (input.title !== undefined && (!title || title.length > 96)) return { error: "Use a title of 1 to 96 characters." };
      const generate = action === "create" && !input.name && title !== "";
      const name = generate ? randomUUID() : (input.name ?? "").trim();
      const records = await loadRoutineJobs(deps.dataDir);
      const dreaming = isDreamingRun(records);
      const run = currentRunScope();
      const idx = records.findIndex((r) => r.name === name);

      if (action === "list") {
        const next = new Map(deps.status?.().map((job) => [job.name, job.nextRunAt]));
        const sessions = listSessions(deps.dataDir);
        const sessionById = new Map(sessions.map((session) => [session.id, session]));
        return {
          total: records.length,
          profiles: deps.profileNames ?? [],
          sessions: sessions.map((session) => ({ id: session.id, name: session.name, default: session.default })),
          jobs: records.map((r) => ({
            name: r.name,
            title: routineTitle(r.name ?? "", r.title),
            schedule: r.schedule,
            nextRunAt: r.paused ? null : next.get(r.name ?? "") ?? null,
            prompt: r.prompt,
            ...(r.profile !== undefined ? { profile: r.profile } : {}),
            ...(r.message !== undefined ? { message: r.message } : {}),
            ...(r.view !== undefined ? { widget: r.view } : {}),
            ...(r.context !== undefined ? { context: r.context } : {}),
            skills: r.skills ?? [],
            paused: r.paused ?? false,
            script: r.script,
            noAgent: r.noAgent ?? false,
            ...(r.notifications !== undefined ? { notifications: r.notifications } : {}),
            ...(r.sessionId !== undefined && r.system !== true && r.internal !== true
              ? { sessionId: r.sessionId, session: { id: r.sessionId, name: sessionById.get(r.sessionId)?.name ?? r.sessionId } }
              : {}),
            system: r.system ?? false,
            internal: r.internal ?? false,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            ...(r.pathRepairs?.length ? { latestPathRepair: r.pathRepairs.at(-1) } : {}),
          })),
        };
      }

      if (action === "create") {
        if (!name) return { error: "missing job name" };
        if (generate && records.some((r) => routineTitle(r.name ?? "", r.title) === title)) {
          return { error: "A routine with this title already exists. Check list before creating another." };
        }
        if (idx !== -1) {
          return { error: `job already exists: ${name}` };
        }
        if (input.sessionId === undefined || input.sessionId.trim() === "") {
          return { ok: false, error: "missing sessionId: pass a chat session id from sessions" };
        }
        const notifications = input.notifications ?? undefined;
        if (notifications !== undefined && input.schedule !== undefined && input.schedule.kind !== "events") {
          return { ok: false, error: "A notification routine runs on events, not on a schedule. Remove the schedule." };
        }
        if (notifications === undefined && input.schedule === undefined) return { error: "missing schedule" };
        if (notifications === undefined && input.schedule?.kind === "events") {
          return { ok: false, error: "An event schedule needs notifications." };
        }
        const schedule = notifications !== undefined ? { kind: "events" as const } : input.schedule!;
        const noAgent = input.noAgent === true;
        const script = (input.script ?? "").trim();
        const hasSkills = Array.isArray(input.skills) && input.skills.length > 0;
        if (noAgent && script === "") return { error: "noAgent requires a script" };
        if (!noAgent && !input.prompt && input.message === undefined && widget === undefined && script === "" && !hasSkills) return { error: "missing prompt" };
        const binding = resolveRoutineSession(deps.dataDir, input.sessionId);
        if ("error" in binding) return { ok: false, error: binding.error };
        const checkedProfile = resolveProfileInput(input.profile ?? "");
        if (checkedProfile.error !== undefined) return { ok: false, error: checkedProfile.error };
        const profile = checkedProfile.id ?? "";
        let definition: RoutineJobDef;
        try {
          definition = defineRoutineJob({
            name,
            ...(title ? { title } : {}),
            schedule,
            prompt: input.prompt ?? "",
            ...(input.message !== undefined ? { message: input.message } : {}),
            ...(widget !== undefined ? { view: widget } : {}),
            sessionId: binding.id,
            ...(profile !== "" ? { profile } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.skills !== undefined ? { skills: input.skills } : {}),
            ...(script !== "" ? { script } : {}),
            ...(noAgent ? { noAgent: true } : {}),
            ...(notifications !== undefined ? { notifications } : {}),
          });
          assertPromptUsable(definition);
        } catch (e) {
          const msg = errorMessage(e);
          return { ok: false, warning: msg, error: msg };
        }

        const resolver: RoutineSkillResolver = routineSkillResolver(deps);
        const pre = await preflightRoutineSkills(input.skills, resolver);
        if (!pre.ok) {
          return { ok: false, blocked: true, warning: pre.warning };
        }
        const now = deps.now ? deps.now() : new Date().toISOString();
        const newRecord: RoutineJobRecord = {
          ...definition,
          paused: false,
          createdAt: now,
          updatedAt: now,
        };
        records.push(newRecord);
        await saveRoutineJobs(deps.dataDir, records);
        await deps.onChange?.(records);
        const { view, ...job } = newRecord;
        return { ok: true, created: name, job: { ...job, ...(view !== undefined ? { widget: view } : {}) } };
      }

      if (!name) return { error: "missing job name" };
      if (action === "get_state" && isValidRoutineName(name)) {
        const state = await loadState(deps.dataDir, name);
        const history = await recentResults(deps.dataDir, name);
        if (idx !== -1 || history.length) {
          return {
            ok: true, name, entries: state.entries, history,
            evidence: history.length
              ? "Up to five retained results, newest first. Unlisted executions are unknown. The current schedule cannot establish past runs."
              : "No execution records available. Whether this routine ran before is unknown.",
          };
        }
      }
      if (idx === -1) return { error: `job not found: ${name}` };
      const current = records[idx]!;

      if (action === "repair_path" || action === "undo_repair") {
        if (run?.routineName !== undefined || run?.nonInteractive === true) {
          return { ok: false, error: "A background run cannot change routine paths. A person can request repair or reversal in chat." };
        }
        if (deps.recoverSessions && activeRoutineSession(deps.dataDir, name) !== undefined) {
          return { ok: false, error: "Wait for the existing routine session to finish before changing its path." };
        }
        const now = deps.now?.() ?? new Date().toISOString();
        try {
          const next = action === "undo_repair"
            ? undoRoutinePathRepair(current, now)
            : await repairPathFromInput(deps, current, input, now);
          records[idx] = next;
          await saveRoutineJobs(deps.dataDir, records);
          await deps.onChange?.(records);
          return action === "undo_repair"
            ? { ok: true, restored: name }
            : { ok: true, repaired: name, verified: "The replacement is readable and the prompt was updated. The routine was not run.", canUndo: true };
        } catch (e) {
          return { ok: false, error: errorMessage(e) };
        }
      }

      if (action === "pause" || action === "resume") {
        const verb = action === "pause" ? "paused" : "resumed";
        if (current.system === true) return { ok: false, error: systemRoutineRejection(name, verb) };
        current.paused = action === "pause";
        current.updatedAt = new Date().toISOString();
        await saveRoutineJobs(deps.dataDir, records);
        await deps.onChange?.(records);
        return { ok: true, [verb]: name, title: routineTitle(name, current.title) };
      }

      if (action === "delete") {
        if (current.system === true) {
          return { ok: false, error: systemRoutineRejection(name, "deleted") };
        }
        records.splice(idx, 1);
        await saveRoutineJobs(deps.dataDir, records);
        await deleteState(deps.dataDir, name);
        await deps.onChange?.(records);
        return { ok: true, deleted: name, title: routineTitle(name, current.title) };
      }

      if (action === "edit") {
        // A system routine's behavior is product code: editing it is what broke the nocturnal
        // design once. Pause it instead.
        if (current.system === true) {
          return { ok: false, error: systemRoutineRejection(name, "edited") };
        }
        const next: RoutineJobRecord = { ...current };
        if (title) next.title = title;
        if (input.prompt !== undefined) next.prompt = input.prompt.trim();
        if (input.message !== undefined) {
          next.message = input.message;
          if (widget === undefined) delete next.view;
        }
        if (widget !== undefined) {
          next.view = widget;
          if (input.message === undefined) delete next.message;
        }
        if (input.sessionId !== undefined) {
          const binding = resolveRoutineSession(deps.dataDir, input.sessionId);
          if ("error" in binding) return { ok: false, error: binding.error };
          next.sessionId = binding.id;
        }
        if (input.profile !== undefined) {
          const profile = (input.profile ?? "").trim();
          if (profile === "") {
            delete next.profile;
          } else {
            const checkedProfile = resolveProfileInput(profile);
            if (checkedProfile.error !== undefined) return { ok: false, error: checkedProfile.error };
            next.profile = checkedProfile.id ?? profile;
          }
        }
        if (input.context !== undefined) {
          if (input.context.trim() !== "") next.context = input.context.trim();
          else delete next.context;
        }
        if (input.schedule !== undefined) next.schedule = input.schedule;
        if (input.skills !== undefined) {
          const resolver: RoutineSkillResolver = routineSkillResolver(deps);
          const pre = await preflightRoutineSkills(input.skills, resolver);
          if (!pre.ok) return { ok: false, blocked: true, warning: pre.warning };
          next.skills = input.skills;
        }
        if (input.script !== undefined) {
          const s = input.script.trim();
          if (s !== "") next.script = s;
          else delete next.script;
        }
        if (input.noAgent !== undefined) {
          if (input.noAgent === true) next.noAgent = true;
          else delete next.noAgent;
        }
        if (input.paused !== undefined) {
          next.paused = input.paused ?? false;
        }
        if (input.notifications === null) delete next.notifications;
        else if (input.notifications !== undefined) next.notifications = input.notifications;
        if (next.notifications !== undefined) {
          if (input.schedule !== undefined && input.schedule.kind !== "events") {
            return { ok: false, error: "A notification routine runs on events, not on a schedule." };
          }
          next.schedule = { kind: "events" };
        } else if (next.schedule.kind === "events") {
          return { ok: false, error: "Give the routine a schedule or notifications." };
        }
        // Never save a record the loader would later reject.
        try {
          const checked = defineRoutineJob(next);
          if (checked.notifications !== undefined) next.notifications = checked.notifications;
          if (checked.view !== undefined) next.view = checked.view;
          if (checked.sessionId !== undefined) next.sessionId = checked.sessionId;
          else delete next.sessionId;
          if (checked.profile !== undefined) next.profile = checked.profile;
          else delete next.profile;
          assertPromptUsable(next);
        } catch (e) {
          const msg = errorMessage(e);
          return { ok: false, warning: msg, error: msg };
        }
        next.updatedAt = new Date().toISOString();
        records[idx] = next;
        await saveRoutineJobs(deps.dataDir, records);
        await deps.onChange?.(records);
        return { ok: true, edited: name, title: routineTitle(name, next.title) };
      }

      if (action === "run") {
        // Internal work is in-process code: handing it to the agent would run an empty turn.
        if (current.paused === true) {
          return { ok: false, error: `"${name}" is paused; resume it before running it.` };
        }
        if (current.notifications !== undefined) {
          return { ok: false, error: `"${name}" has a notification intake and no scheduled run; there is no case to run manually.` };
        }
        if (current.internal === true) {
          return { ok: false, error: `"${name}" is an internal system routine and cannot be run manually.` };
        }
        if (current.message !== undefined) {
          return { ok: true, executed: name, output: current.message, message: "scheduled message preview" };
        }
        if (current.view !== undefined) {
          return { ok: true, executed: name, output: current.view.title, widget: current.view, message: "scheduled widget preview" };
        }
        return runManualRoutine(deps, current);
      }

      if (action === "log") {
        if (!input.summary?.trim()) return { error: "missing summary for log action" };
        const ownRun = name === run?.routineName;
        if (ownRun && input.status === undefined) {
          return { ok: false, error: "routine log requires status success or failed for your own run." };
        }
        const report = ownRun ? run?.routineReport : undefined;
        if (input.context?.trim()) return { ok: false, error: "Use summary for the activity report. Private context goes on send_message." };
        if (input.journal === true) {
          if (!dreaming || deps.appendDreamingJournal === undefined) {
            return { ok: false, error: "journal: true applies to Dreaming's own state log." };
          }
          await deps.appendDreamingJournal(input.summary);
        }
        const state = await logState(deps.dataDir, name, input.summary, current.stateMaxEntries, deps.now, input.status);
        if (report) {
          report.summary = redact(oneLine(input.summary)).slice(0, 800);
          if (input.status !== undefined) report.status = input.status;
        }
        return { ok: true, logged: name, entries: state.entries.length, ...(input.status !== undefined ? { status: input.status } : {}) };
      }

      if (action === "clear_state") {
        await clearState(deps.dataDir, name);
        return { ok: true, cleared: name };
      }

      return { error: `unrecognized action: ${action}` };
  };
  const resolveProfileInput = (raw: string): { id?: string; error?: string } => {
    const profile = raw.trim();
    if (profile === "") return {};
    if (deps.profileIdFor !== undefined) {
      const id = deps.profileIdFor(profile);
      if (id !== undefined) return { id };
      return {
        error: `unknown model profile "${profile}". available: ${deps.profileNames?.join(", ") || "(none)"}`,
      };
    }
    if (deps.profileNames !== undefined && !deps.profileNames.includes(profile)) {
      return {
        error: `unknown model profile "${profile}". available: ${deps.profileNames.join(", ") || "(none)"}`,
      };
    }
    return { id: profile };
  };
  const profiles = deps.profileNames ?? [];
  const profileNote = () => profiles.length > 0
    ? ` Model profiles available for the profile field: ${profiles.join(", ")}.`
    : "";
  const description = () => `Schedules routines and keeps state between runs. Present the title to the person and use name as the stable ID for actions. Use message for a one-shot with prepared text, widget for a one-shot that delivers a widget drawn now instead of text, prompt for work that needs judgment, or script for a deterministic check. Bind a routine's deliveries and journal entries to a chat session with sessionId, using the id from sessions; it is required on create. noAgent delivers script stdout directly. Add notifications to a model-driven routine for event intake without a clock schedule. Choose notifications.target when creating or editing it. Each ready case goes directly to one target. Use isolated (default) for an independent routine run or session to continue the bound conversation with its existing decisions. The session route skips the isolated model and uses the chat's active model and context. The collector runs as Node by default, or as a codemode function body with runtime codemode that can call core tools including browser (except handoff) and external tools, receiving the previous cursor as cursor and returning the batch. Only nextRunAt is scheduled by the current clock. Later times are estimates. Execution, a positive finding and delivery are separate facts. Use get_state by name for saved progress and the last five results newest first, where skipped, error and failed are distinct outcomes. Use log with summary for verified work; for your own run, status success or failed is required, and the last own log supplies the run's status and activity report to Journal. On a Dreaming run's own log, journal: true submits the summary as an activity report for Journal. A verified path repair uses repair_path with the listed updatedAt and evidence; undo_repair reverses it in chat. System routines are always active and cannot be paused, resumed, edited or deleted.${profileNote()}`;
  const created = tool({
    get description() {
      return description();
    },
    inputSchema: zodSchema(InputSchema),
    execute: async (request: Input) => {
      const action = request.action ?? "list";
      const widget = action === "create" || action === "edit" ? await preparedWidget(request.widget, deps.drawWidget) : undefined;
      if (widget === null) return { ok: false, error: "The widget could not be drawn. Pass its code or use message." };
      const input = { ...request, widget };
      // `run` executes the agent and re-enters the toolset: out of the queue, so a nested
      // routine call cannot deadlock.
      return MUTATING_JOB_ACTIONS.has(action)
        ? withPathLock(routineJobsFile(deps.dataDir), () => executeInner(input))
        : executeInner(input);
    },
  });
  return created;
}
