import { randomUUID } from "node:crypto";
import { defaultSessionId } from "../session/sessions.js";
import {
  clearSubagentRun,
  getSession,
  listSubagentRuns,
  saveSubagentRun,
  setSessionError,
  updateSessionState,
  type AgentSession,
  type SubagentRun,
} from "./sessions.js";
import { clearTurnCheckpoint } from "../session/turn-checkpoints.js";
import { currentRunScope, withRoutineOwned } from "../tools/run-scope.js";
import { finishRunDelivery } from "./delegate-delivery.js";
import { runWorkerRound } from "./delegate-runs.js";
import { activeRuns, notifyActive, trackWorker } from "./delegate-state.js";
import type { SubagentOutcome } from "./pool.js";
import type { GoalVerdict } from "./goal.js";
import type { DelegateTaskDeps } from "./delegate-tools.js";

// --- Run a normal session in the background ---

export async function runSession(
  dataDir: string,
  session: AgentSession,
  goal: string,
  context: string,
  deps: DelegateTaskDeps,
  resume?: SubagentRun,
): Promise<void> {
  const controller = new AbortController();
  const owner = resume?.owner ?? (currentRunScope()?.routineName ?? "");
  const routineOwned = resume?.routineOwned ?? (currentRunScope()?.routineName !== undefined);
  const parentSessionId =
    resume?.parentSessionId ?? currentRunScope()?.chatSessionId ?? deps.profileAgentId ?? defaultSessionId(dataDir);
  activeRuns.set(session.id, { controller, name: session.name, sessionId: parentSessionId });
  notifyActive(deps);
  const run: SubagentRun = resume ?? {
    version: 1,
    runId: randomUUID(),
    sessionId: session.id,
    name: session.name,
    owner,
    parentSessionId,
    routineOwned,
    goalMode: false,
    goal,
    task: context === "" ? goal : `Goal: ${goal}\n\nContext:\n${context}`,
    phase: "working",
    taskStored: false,
  };
  if (resume === undefined) saveSubagentRun(dataDir, run);
  let outcome: SubagentOutcome | undefined;
  let resumedDelivery = false;
  try {
    if (run.phase === "delivering" && run.outcome !== undefined) {
      resumedDelivery = true;
    } else {
      outcome = await withRoutineOwned(run.routineOwned, () => runWorkerRound(dataDir, session, run, deps, controller, resume !== undefined));
    }
  } finally {
    if (activeRuns.get(session.id)?.controller === controller) {
      activeRuns.delete(session.id);
      notifyActive(deps);
    }
  }
  if (controller.signal.aborted) return;
  if (resumedDelivery) {
    await finishRunDelivery(dataDir, session, run, deps);
    return;
  }
  if (outcome === undefined) return;
  await finishRunDelivery(dataDir, session, run, deps, { ...outcome, goal });
}

// --- Run a goal session: worker round -> reviewer -> completed | feedback | aborted ---

export async function runGoalSession(
  dataDir: string,
  session: AgentSession,
  firstTask: string,
  deps: DelegateTaskDeps,
  resume?: SubagentRun,
): Promise<void> {
  const controller = new AbortController();
  const goal = resume?.goal ?? session.goal;
  const owner = resume?.owner ?? (currentRunScope()?.routineName ?? "");
  const routineOwned = resume?.routineOwned ?? (currentRunScope()?.routineName !== undefined);
  const parentSessionId =
    resume?.parentSessionId ?? currentRunScope()?.chatSessionId ?? deps.profileAgentId ?? defaultSessionId(dataDir);
  activeRuns.set(session.id, { controller, name: session.name, sessionId: parentSessionId });
  notifyActive(deps);
  const run: SubagentRun = resume ?? {
    version: 1,
    runId: randomUUID(),
    sessionId: session.id,
    name: session.name,
    owner,
    parentSessionId,
    routineOwned,
    goalMode: true,
    goal,
    task: firstTask,
    nextPrompt: firstTask,
    phase: "working",
    taskStored: false,
  };
  if (resume === undefined) saveSubagentRun(dataDir, run);
  let nextPrompt = run.nextPrompt ?? run.task;
  let pendingOutcome: SubagentOutcome | undefined =
    (run.phase === "review" || run.phase === "delivering") && run.outcome !== undefined
      ? { ...run.outcome }
      : undefined;
  let firstRound = resume !== undefined;

  const finish = async (outcome?: SubagentOutcome): Promise<void> => {
    if (activeRuns.get(session.id)?.controller === controller) {
      activeRuns.delete(session.id);
      notifyActive(deps);
    }
    await finishRunDelivery(dataDir, session, run, deps, outcome);
  };

  try {
    if (run.phase === "delivering" && run.outcome !== undefined) {
      await finish();
      return;
    }
    for (let cycle = 0; ; cycle += 1) {
      if (controller.signal.aborted) return;
      if (cycle >= 12) {
        await finish({ id: session.id, goal, ok: false, result: "The goal review did not converge after 12 cycles." });
        return;
      }
      let outcome = pendingOutcome;
      pendingOutcome = undefined;
      if (outcome === undefined) {
        run.phase = "working";
        run.task = nextPrompt;
        run.nextPrompt = nextPrompt;
        saveSubagentRun(dataDir, run);
        outcome = await withRoutineOwned(run.routineOwned, () => runWorkerRound(dataDir, session, run, deps, controller, firstRound));
        firstRound = false;
        if (controller.signal.aborted || outcome === undefined) return;
      } else {
        firstRound = false;
      }
      if (!outcome.ok || deps.review === undefined) {
        await finish(outcome);
        return;
      }

      run.phase = "review";
      run.outcome = { id: outcome.id, goal: outcome.goal, ok: outcome.ok, result: outcome.result };
      saveSubagentRun(dataDir, run);

      const { review } = deps;
      let verdict: GoalVerdict;
      try {
        verdict = await withRoutineOwned(run.routineOwned, () => review({
          workerSessionId: "session-" + session.id,
          goal,
          answer: outcome.result,
          signal: controller.signal,
          ...(session.profile !== undefined ? { profile: session.profile } : {}),
        }));
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        setSessionError(dataDir, session.id, msg);
        updateSessionState(dataDir, session.id, "idle");
        await finish({ id: session.id, goal, ok: false, result: `The reviewer failed: ${msg}` });
        return;
      }
      if (controller.signal.aborted) return;

      if (verdict.verdict === "completed") {
        await finish(outcome);
        return;
      }
      if (verdict.verdict === "aborted") {
        await finish({
          id: session.id,
          goal,
          ok: false,
          result: `Goal aborted by the reviewer: ${verdict.feedback}\n\nWorker's last report:\n${outcome.result}`,
        });
        return;
      }
      nextPrompt = verdict.feedback;
      run.phase = "working";
      run.task = nextPrompt;
      run.nextPrompt = nextPrompt;
      run.taskStored = false;
      run.outcome = undefined;
      run.outcomeAt = undefined;
      saveSubagentRun(dataDir, run);
    }
  } finally {
    if (activeRuns.get(session.id)?.controller === controller) {
      activeRuns.delete(session.id);
      notifyActive(deps);
    }
  }
}

/** Continues the subagent runs a previous process left in flight. Returns how many resumed. */
export function resumeSubagentRuns(
  dataDir: string,
  deps: DelegateTaskDeps,
  match: (run: SubagentRun) => boolean = () => true,
): number {
  let resumed = 0;
  for (const run of listSubagentRuns(dataDir)) {
    if (!match(run)) continue;
    if (activeRuns.has(run.sessionId)) continue;
    const session = getSession(dataDir, run.sessionId, run.owner);
    if (session === undefined) {
      clearSubagentRun(dataDir, run.sessionId, run.runId);
      clearTurnCheckpoint(dataDir, `session-${run.sessionId}`, run.runId);
      continue;
    }
    resumed += 1;
    trackWorker(run.goalMode
      ? runGoalSession(dataDir, session, run.task, deps, run)
      : runSession(dataDir, session, run.goal, "", deps, run));
  }
  return resumed;
}
