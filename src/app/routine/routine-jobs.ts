import type { Tool } from "ai";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { channelPreApprover } from "../../gateway/channel.js";
import type { Channel } from "../../gateway/index.js";
import { VoiceChannel } from "../../gateway/call/channel-state.js";
import { log } from "../../logger.js";
import {
  appendActivityReport, journalPathFor, journalWindowEnd, latestJournalCutoff, localDate, parseJournalDate, publishJournalDay,
} from "../../memory/journal.js";
import { closeDreamingRun, dreamingDate, ensureDreamingRun, pruneDreamingDrafts, verifiedDreamingRoot } from "../../memory/dreaming.js";
import { DREAMING_NAME, JOURNAL_CLOSE_NAME } from "../../routine/defaults.js";
import { readExecutionsInRange } from "../../routine/executions.js";
import { effectiveRoutineProfile, routineSessionDestination } from "../../routine/jobs.js";
import { routineTitle } from "../../routine/title.js";
import type { JobFn } from "../../routine/registry.js";
import { withDb } from "../../storage/database.js";
import type { RoutineReport } from "../../routine/sessions.js";
import type { RoutineExecuteFn } from "../../routine/tool.js";
import type { RoutineExecuteOptions } from "../../routine/runner.js";
import { defaultSessionId, listSessions, recordTurn } from "../../session/index.js";
import type { ModelCapabilities } from "../../llm/provider.js";
import { DEFAULT_MODEL_PROFILE_ID } from "../../llm/model-profiles.js";
import { currentRunScope, withRunScope } from "../../tools/run-scope.js";
import type { Policy } from "../../tools/policy.js";
import { createRoutineSendTool, type SendRef } from "../../tools/send-message.js";
import { runRoutineModel } from "./routine-model.js";
import { previousDay } from "./routine-tools.js";
import type { RoutineModelChoice } from "./routine-types.js";
import type { ProviderFor } from "../turn/turn.js";

export interface RoutineJobRuntimeDeps {
  health?: import("../models/profile-health.js").ProfileHealth;
  dataDir: string;
  memoryDir?: string;
  routineMemoryOpts: { memoryDir?: string };
  policy: Policy;
  channels: Channel[];
  modelFor: (profile?: string) => RoutineModelChoice;
  getRoutineTools: () => Record<string, Tool>;
  buildSystem: (
    routineModel: string,
    tools: Record<string, Tool>,
    role: "routine" | "dreaming",
    draftRoot?: string,
  ) => Promise<string>;
  createProviderFor: ProviderFor;
  runOnce?: typeof import("../../llm/loop.js").runOnce;
}

export function createRoutineExecutor(deps: RoutineJobRuntimeDeps): RoutineExecuteFn {
  const { dataDir, memoryDir, routineMemoryOpts, policy, channels, modelFor, getRoutineTools, buildSystem, createProviderFor } = deps;
  const memoryOpts = memoryDir !== undefined ? { memoryDir } : {};
  const runningJobs = new Set<string>();
  const executeRoutineJob = async (
    job: Parameters<RoutineExecuteFn>[0],
    userMessage: string,
    opts?: RoutineExecuteOptions,
  ): Promise<string> => {
    const jobName = (job.name ?? "").trim();
    const key = opts?.notification ? `${jobName}\0${opts.notification.id}` : jobName;
    if (key !== "" && runningJobs.has(key)) {
      throw new Error(`routine job "${jobName}" is already running`);
    }
    if (key !== "") runningJobs.add(key);
    try {
      return await runRoutineJob(job, userMessage, opts);
    } finally {
      if (key !== "") runningJobs.delete(key);
    }
  };
  const runRoutineJob = async (
    job: Parameters<RoutineExecuteFn>[0],
    userMessage: string,
    opts?: RoutineExecuteOptions,
  ): Promise<string> => {
    const profileNow = () => effectiveRoutineProfile(dataDir, job) ?? DEFAULT_MODEL_PROFILE_ID;
    const profile = profileNow();
    let chosen = modelFor(profile);
    const mod = chosen.model.trim();
    const modelError = chosen.modelError;
    if (modelError !== undefined) throw new Error(modelError);
    const jobName = (job.name ?? "").trim();
    const dreaming = jobName === DREAMING_NAME && job.system === true;
    const runDate = dreaming ? dreamingDate() : undefined;
    if (dreaming) {
      const pruned = await pruneDreamingDrafts(dataDir, memoryOpts);
      if (pruned.length > 0) log.info(`[dreaming] pruned draft folders: ${pruned.join(", ")}`);
      await ensureDreamingRun(dataDir, runDate!, new Date(), memoryOpts);
    }
    const tools: Record<string, Tool> = { ...getRoutineTools() };
    const voice = new VoiceChannel();
    voice.initiatorKind = opts?.notificationCase ? "notification" : "routine";
    voice.initiatorTitle = routineTitle(jobName, job.title);
    const sendRef: SendRef = { used: false, silent: false };
    const delivery = createRoutineSendTool({ dataDir, policy }, sendRef);
    tools["send_message"] = delivery;
    const draftRoot = runDate === undefined ? undefined : join(verifiedDreamingRoot(dataDir), runDate);
    const system = await buildSystem(mod, tools, dreaming ? "dreaming" : "routine", draftRoot);
    const report: RoutineReport = opts?.session?.report ?? {};
    if (opts?.session) opts.session.report = report;
    const destination = routineSessionDestination(dataDir, job.sessionId);
    const signal = opts?.signal ?? currentRunScope()?.signal;
    const approver = channelPreApprover(channels, destination, signal);
    const scope = {
      routineReport: report,
      voice, sendRef,
      sessionId: opts?.session?.id ?? `routine-${randomUUID()}`,
      chatSessionId: destination,
      approver,
      routineName: jobName,
      modelProfile: chosen.profile ?? profile,
      ...(chosen.capabilities !== undefined ? { capabilities: { ...chosen.capabilities } } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    // A retry comes minutes later: it follows whatever the profile says by then.
    const refresh = (): string => {
      const id = profileNow();
      const next = modelFor(id);
      if (next.model !== chosen.model && scope.capabilities !== undefined) {
        // The running tools hold this same object, so it changes in place.
        for (const field of Object.keys(scope.capabilities) as (keyof ModelCapabilities)[]) delete scope.capabilities[field];
        Object.assign(scope.capabilities, next.capabilities);
      }
      chosen = next;
      return chosen.profile ?? id;
    };
    try {
      const text = await voice.drive(userMessage, opts?.signal, undefined, async (message, signal, first) => {
        if (!first) scope.sendRef = { used: false, silent: false };
        return withRunScope({ ...scope, signal }, () => runRoutineModel(() => chosen, system, message, tools, {
          createProviderFor,
          observe: deps.health && opts?.session
            ? (execute, abort) => deps.health!.routine(refresh, opts.session!, destination, execute, abort)
            : chosen.observe,
          ...(opts?.session !== undefined ? { dataDir, session: opts.session } : {}),
          ...(deps.runOnce !== undefined ? { runOnce: deps.runOnce } : {}),
        }, signal));
      });
      const normalRoutine = !dreaming;
      if (normalRoutine && report.status === "success") {
        if (!report.summary) {
          report.summary = report.tools?.length
            ? `No work summary. Tools invoked: ${report.tools.join(", ")}.`
            : "No work summary supplied.";
        }
        const origin = opts?.notificationCase ? "notification" : "routine";
        const label = `[${origin}:${jobName}${voice.callId ? ` call:${voice.callId}` : ""}]`;
        await appendActivityReport(dataDir, localDate(), `${label} ${report.summary}`, routineMemoryOpts, scope.sessionId, {
          sessionId: destination,
          routine: jobName,
          source: origin,
        }).catch((err) => log.error(`[routine:${jobName}] activity report failed: ${String(err)}`));
      }
      const handoff = scope.sendRef.context ?? (voice.callId && report ? report.summary : undefined);
      if (handoff) {
        await recordTurn(dataDir, destination, [{
          role: "user", name: "routine",
          content: `[routine:${jobName} @ ${new Date().toISOString()}] Private context (no user delivery): ${voice.callId ? `Call ${voice.callId}. ` : ""}${handoff}`,
        }]);
      }
      if (dreaming) {
        const outcome = report.status === "failed"
          ? `model failure${report.summary ? `: ${report.summary}` : ""}`
          : report.status === undefined ? "missing routine log" : text.trim() === "" ? "missing final response" : "ok";
        await closeDreamingRun(dataDir, runDate!, outcome, new Date(), memoryOpts);
      }
      return text;
    } catch (error) {
      if (dreaming) await closeDreamingRun(dataDir, runDate!, error instanceof Error ? error.message : String(error), new Date(), memoryOpts);
      throw error;
    }
  };
  return executeRoutineJob;
}

/** The cursor is the start of the next unpublished window; a date closes once its 03:50 end passed. */
export function journalSchedule(dataDir: string) {
  let lastSeenDay = -1;
  return (scheduled: Date, now: Date) => {
    const today = previousDay(now).end.getTime();
    const progress = withDb(dataDir, db => {
      if (today !== lastSeenDay) {
        db.prepare("INSERT OR IGNORE INTO server_days VALUES(?)").run(today);
        lastSeenDay = today;
      }
      return db.prepare("SELECT next_day FROM journal_progress WHERE id=1").get();
    });
    if (!progress) return false;
    const cursor = new Date(Number(progress["next_day"]));
    if (Number.isNaN(cursor.getTime())) return false;
    return journalWindowEnd(localDate(cursor)).getTime() <= scheduled.getTime();
  };
}

export interface RoutineJournalCloseDeps {
  dataDir: string;
  routineMemoryOpts: { memoryDir?: string };
}

export function createNativeRoutines(deps: RoutineJournalCloseDeps): Record<string, JobFn> {
  const { dataDir, routineMemoryOpts } = deps;

  async function backfillOutcomes(start: Date, end: Date): Promise<void> {
    const knownSessions = new Set(listSessions(dataDir).map((session) => session.id));
    const fallback = defaultSessionId(dataDir);
    for (const run of await readExecutionsInRange(dataDir, {
      endedSince: start.toISOString(),
      endedUntil: end.toISOString(),
    })) {
      const ended = new Date(run.endedAt);
      if (Number.isNaN(ended.getTime()) || ended.getTime() < start.getTime() || ended.getTime() >= end.getTime()) continue;
      if (run.job === JOURNAL_CLOSE_NAME || run.ok) continue;
      const status = run.skipReason ? "skipped" : run.failureKind === "runtime" ? "error" : "failed";
      const detail = (run.error ?? run.skipReason ?? "").slice(0, 240);
      const sessionId = run.sessionId !== undefined && knownSessions.has(run.sessionId) ? run.sessionId : fallback;
      const body = `[routine:${run.job}] ${status}${detail === "" ? "" : `: ${detail}`}`;
      await appendActivityReport(dataDir, localDate(ended), body, routineMemoryOpts, `execution:${run.job}:${run.endedAt}:${sessionId}`, {
        at: ended,
        sessionId,
        routine: run.job,
        source: "routine",
      });
    }
  }

  async function offline(date: string): Promise<boolean> {
    const day = parseJournalDate(date).getTime();
    return withDb(dataDir, db => Boolean(db.prepare(`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM server_days WHERE day < ?)
        AND NOT EXISTS (SELECT 1 FROM server_days WHERE day = ?)
    `).get(day, day)));
  }

  return {
    "journal-close": async (_signal, scheduledAt = new Date()) => {
      const cutoff = latestJournalCutoff(scheduledAt);
      for (;;) {
        const saved = withDb(dataDir, db => db.prepare("SELECT next_day FROM journal_progress WHERE id=1").get());
        const start = new Date(Number(saved?.["next_day"] ?? Number.NaN));
        if (Number.isNaN(start.getTime())) return;
        const date = localDate(start);
        const end = journalWindowEnd(date);
        if (end.getTime() > cutoff.getTime()) return;
        const existing = await readFile(journalPathFor(dataDir, date, routineMemoryOpts), "utf8").catch(() => "");
        if (existing.trim() === "") {
          await backfillOutcomes(start, end);
          await publishJournalDay({
            dataDir,
            date,
            start,
            end,
            memoryOpts: routineMemoryOpts,
            offline: await offline(date),
          });
        }
        withDb(dataDir, db => {
          db.prepare("UPDATE journal_progress SET next_day=? WHERE id=1").run(end.getTime());
          db.prepare("DELETE FROM server_days WHERE day < (SELECT max(day) FROM server_days WHERE day < ?)").run(end.getTime());
        });
      }
    },
  };
}
