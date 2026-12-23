import type { Tool } from "ai";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { channelPreApprover } from "../../gateway/channel.js";
import type { Channel } from "../../gateway/index.js";
import { VoiceChannel } from "../../gateway/call/channel-state.js";
import { log } from "../../logger.js";
import { appendActivityReport, closeQuietDay, localDate, localTime } from "../../memory/journal.js";
import { closeDreamingRun, dreamingDate, ensureDreamingRun, pruneDreamingDrafts, verifiedDreamingRoot } from "../../memory/dreaming.js";
import { DREAMING_NAME, JOURNAL_CLOSE_NAME } from "../../routine/defaults.js";
import { readExecutionsInRange } from "../../routine/executions.js";
import { effectiveRoutineProfile, routineSessionDestination } from "../../routine/jobs.js";
import { routineTitle } from "../../routine/title.js";
import type { JobFn } from "../../routine/registry.js";
import { formatRoutineTiming } from "../../routine/jobs-message.js";
import { withDb } from "../../storage/database.js";
import type { RoutineReport } from "../../routine/sessions.js";
import type { RoutineExecuteFn } from "../../routine/tool.js";
import type { RoutineExecuteOptions } from "../../routine/runner.js";
import { defaultSessionId, listSessions, loadTranscriptFrom, recordTurn } from "../../session/index.js";
import type { ModelCapabilities } from "../../llm/provider.js";
import { DEFAULT_MODEL_PROFILE_ID } from "../../llm/model-profiles.js";
import type { TranscriptMessage } from "../../session/index.js";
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
        const instruction = voice.live
          ? `${system}\nYou are in a live call in this same session. Use tools as needed. Close each spoken turn with a brief send_message. After hangup, finish the agreed work and record the outcome.`
          : system;
        return withRunScope({ ...scope, signal }, () => runRoutineModel(() => chosen, instruction, message, tools, {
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
        await appendActivityReport(dataDir, localDate(), `${label} ${report.summary}`, routineMemoryOpts, scope.sessionId, { sessionId: destination })
          .catch((err) => log.error(`[routine:${jobName}] activity report failed: ${String(err)}`));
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

/** The persisted cursor is the first date still needing publication. */
export function journalSchedule(dataDir: string, isDown: () => boolean) {
  let lastSeenDay = -1;
  return (scheduled: Date, now: Date) => {
    const today = previousDay(now).end.getTime();
    const target = previousDay(scheduled).end.getTime();
    const progress = withDb(dataDir, db => {
      if (today !== lastSeenDay) {
        db.prepare("INSERT OR IGNORE INTO server_days VALUES(?)").run(today);
        lastSeenDay = today;
      }
      return db.prepare("SELECT next_day,attempts,retry_at FROM journal_progress WHERE id=1").get();
    });
    if (!progress || Number(progress["next_day"]) >= target) return false;
    if (Number(progress["attempts"]) >= 3) return !isDown() && Number(progress["retry_at"]) <= now.getTime();
    return Number(progress["retry_at"]) <= now.getTime();
  };
}

export interface RoutineJournalCloseDeps {
  dataDir: string;
  routineMemoryOpts: { memoryDir?: string };
  enqueueJournal: (span: TranscriptMessage[], date?: string, timing?: string) => Promise<string | void>;
}

export function createNativeRoutines(deps: RoutineJournalCloseDeps): Record<string, JobFn> {
  const { dataDir, routineMemoryOpts, enqueueJournal } = deps;
  async function close(day: { start: Date; end: Date }, timing: string): Promise<void> {
    const date = localDate(day.start);
    const sessions = listSessions(dataDir);
    const knownSessions = new Set(sessions.map((session) => session.id));
    const defaultId = defaultSessionId(dataDir);
    const messages = (await Promise.all(
      sessions.map((session) => loadTranscriptFrom(dataDir, session.id, 0, day)),
    )).flat();
    const outcomesBySession = new Map<string, string[]>();
    for (const run of await readExecutionsInRange(dataDir, { endedSince: day.start.toISOString(), endedUntil: day.end.toISOString() })) {
      const end = new Date(run.endedAt);
      if (localDate(end) !== date || run.job === JOURNAL_CLOSE_NAME) continue;
      const omitted = run.summary?.startsWith("No work summary. Tools invoked:");
      if (run.ok && !omitted && run.result !== "queued" && run.result !== "delivered") continue;
      const status = run.skipReason ? "skipped" : run.ok ? run.result : run.failureKind === "runtime" ? "error" : "failed";
      const detail = run.error ?? run.skipReason ?? (omitted ? run.summary : "");
      const bound = run.sessionId;
      const sessionId = bound !== undefined && knownSessions.has(bound) ? bound : defaultId;
      const lines = outcomesBySession.get(sessionId) ?? [];
      lines.push(`${localTime(end)} [${run.job}] ${status} ${detail?.slice(0, 240) ?? ""}`);
      outcomesBySession.set(sessionId, lines);
    }
    for (const [sessionId, lines] of outcomesBySession) {
      await appendActivityReport(dataDir, date, lines.join("\n"), routineMemoryOpts, `execution outcomes:${sessionId}`, { at: day.start, sessionId });
    }
    if (!messages.length) {
      // Before monitoring began we cannot distinguish downtime from an idle server.
      const offline = withDb(dataDir, db => Boolean(db.prepare(`
        SELECT 1 WHERE EXISTS (SELECT 1 FROM server_days WHERE day < ?)
          AND NOT EXISTS (SELECT 1 FROM server_days WHERE day = ?)
      `).get(day.start.getTime(), day.start.getTime())));
      if (await closeQuietDay(dataDir, date, offline, routineMemoryOpts)) return;
    }
    if (await enqueueJournal(messages, date, timing) === undefined) throw new Error("Journal close failed for " + date);
  }

  return {
    "journal-close": async (_signal, scheduledAt = new Date()) => {
      const started = new Date();
      const target = previousDay(scheduledAt);
      const saved = withDb(dataDir, db => db.prepare("SELECT next_day FROM journal_progress WHERE id=1").get());
      let start = new Date(Number(saved?.["next_day"] ?? target.start.getTime()));
      while (start < target.end) {
        const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
        const due = new Date(end);
        due.setHours(scheduledAt.getHours(), scheduledAt.getMinutes(), 0, 0);
        try {
          await close({ start, end }, formatRoutineTiming(due, started));
        } catch (err) {
          withDb(dataDir, db => db.prepare(`UPDATE journal_progress SET attempts=attempts+1, retry_at=?
            WHERE id=1`).run(Date.now() + 300_000));
          throw err;
        }
        withDb(dataDir, db => {
          db.prepare("INSERT OR REPLACE INTO journal_progress(id,next_day) VALUES(1,?)").run(end.getTime());
          db.prepare("DELETE FROM server_days WHERE day < (SELECT max(day) FROM server_days WHERE day < ?)").run(end.getTime());
        });
        start = end;
      }
    },
  };
}
