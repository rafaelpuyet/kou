// Multi-action delegate_task: start/send/tail/list/finish over a persistent session.
// A session started with `goal: true` runs its prompt as a goal: after every worker run a
// fresh reviewer decides whether the goal is met, sends feedback back into the same session,
// or stops the goal.
import { randomUUID } from "node:crypto";
import { loadTranscript } from "../session/store.js";
import { clearTurnCheckpoint } from "../session/turn-checkpoints.js";
import {
  clearSubagentRun,
  countSessions,
  createSession,
  deleteSession,
  getSession,
  listSessions,
  setSessionGoal,
  setSessionProfile,
} from "./sessions.js";
import { currentRunScope } from "../tools/run-scope.js";
import {
  DELEGATE_TASK_MAX_CONTEXT_CHARS,
  DELEGATE_TASK_MAX_GOAL_CHARS,
  DELEGATE_TASK_MAX_SESSIONS,
  parseProfile,
  type DelegateTaskDeps,
  type DelegateTaskResult,
} from "./delegate-tools.js";
import { activeRuns, compactions, notifyActive, trackWorker } from "./delegate-state.js";
import { runGoalSession, runSession } from "./delegate-lifecycle.js";

export { activeSubagents } from "./delegate-state.js";
export { DELEGATION_SYSTEM, filterDelegateTaskTools } from "./delegate-tools.js";
export type { DelegateTaskDeps, DelegateTaskForkFn, DelegateTaskResult } from "./delegate-tools.js";
export { resumeSubagentRuns } from "./delegate-lifecycle.js";
import { SUBAGENT_MESSAGE_NAME } from "./delivery.js";

// --- Main entry point ---

export async function runDelegateTask(
  action: string,
  input: Record<string, unknown>,
  deps: DelegateTaskDeps,
): Promise<DelegateTaskResult> {
  const dataDir = deps.dataDir;
  const owner = currentRunScope()?.routineName ?? "";

  switch (action) {
    case "list": {
      const sessions = listSessions(dataDir, owner).map((session) =>
        activeRuns.has(session.id) ? { ...session, state: "running" as const } : session);
      return { action, sessions };
    }

    case "start": {
      const prompt = String(input.prompt ?? "").trim();
      if (!prompt) return { action, error: "prompt is required" };
      if (prompt.length > DELEGATE_TASK_MAX_GOAL_CHARS) return { action, error: `prompt exceeds ${DELEGATE_TASK_MAX_GOAL_CHARS} chars` };
      const context = String(input.context ?? "").trim();
      if (context.length > DELEGATE_TASK_MAX_CONTEXT_CHARS) return { action, error: `context exceeds ${DELEGATE_TASK_MAX_CONTEXT_CHARS} chars` };
      const goalMode = input.goal === true;
      const name = String(input.name ?? "").trim() || `session-${randomUUID().slice(0, 8)}`;
      if (countSessions(dataDir) >= DELEGATE_TASK_MAX_SESSIONS) {
        return { action, error: `subagent limit reached (${DELEGATE_TASK_MAX_SESSIONS} sessions)` };
      }
      const parsedProfile = input.profile === undefined ? {} : parseProfile(deps, input.profile);
      if (parsedProfile.error !== undefined) return { action, error: parsedProfile.error };
      const profile = input.profile === undefined
        ? (currentRunScope()?.modelProfile ?? "")
        : (parsedProfile.profile ?? "");
      const id = randomUUID();

      const session = createSession(
        dataDir,
        { id, name, state: "idle", goal: goalMode ? prompt : "", ...(profile !== "" ? { profile } : {}) },
        owner,
      );

      // Launch in background (fire-and-forget)
      if (goalMode) {
        const firstTask = context === "" ? prompt : `Goal: ${prompt}\n\nContext:\n${context}`;
        trackWorker(runGoalSession(dataDir, session, firstTask, deps));
      } else {
        trackWorker(runSession(dataDir, session, prompt, context, deps));
      }

      return { action, id: session.id, text: `Started session ${session.id} (${name}).` };
    }

    case "send": {
      const id = String(input.sessionId ?? "").trim();
      if (!id) return { action, error: "sessionId is required" };
      const session = getSession(dataDir, id, owner);
      if (!session) return { action, error: `session ${id} not found` };
      const prompt = String(input.prompt ?? "").trim();
      if (!prompt) return { action, error: "prompt is required" };
      const parsedProfile = input.profile === undefined ? {} : parseProfile(deps, input.profile);
      if (parsedProfile.error !== undefined) return { action, error: parsedProfile.error };
      let activeSession = session;
      if (input.profile !== undefined) {
        const nextProfile = parsedProfile.profile ?? "";
        setSessionProfile(dataDir, id, nextProfile);
        activeSession = { ...session };
        if (nextProfile !== "") activeSession.profile = nextProfile;
        else delete activeSession.profile;
      }

      // A new prompt cuts the run in flight; the child is told to follow the new one.
      // Drop the old run's record and checkpoint first so its unwind cannot touch the new one.
      clearSubagentRun(dataDir, id);
      clearTurnCheckpoint(dataDir, `session-${id}`);
      activeRuns.get(id)?.controller.abort(new Error("superseded by a new prompt"));
      activeRuns.delete(id);
      notifyActive(deps);
      if (activeSession.goal !== "") {
        // In a goal session the prompt rewrites the whole goal; history stays.
        setSessionGoal(dataDir, id, prompt);
        trackWorker(runGoalSession(dataDir, { ...activeSession, goal: prompt }, prompt, deps));
      } else {
        trackWorker(runSession(dataDir, activeSession, prompt, "", deps));
      }

      return { action, id, text: `Sent prompt to session ${id}.` };
    }

    case "tail": {
      const id = String(input.sessionId ?? "").trim();
      if (!id) return { action, error: "sessionId is required" };
      const session = getSession(dataDir, id, owner);
      if (!session) return { action, error: `session ${id} not found` };
      const agentId = `session-${id}`;
      const msgs = await loadTranscript(dataDir, agentId);
      const last = msgs.slice(-5);
      const text = last.map((m) => `[${m.role}] ${m.name === SUBAGENT_MESSAGE_NAME ? m.content : m.content.slice(0, 300)}`).join("\n");
      return { action, id, text: text || "(no output yet)" };
    }

    case "finish": {
      const id = String(input.sessionId ?? "").trim();
      if (!id) return { action, error: "sessionId is required" };
      if (!getSession(dataDir, id, owner)) return { action, error: `session ${id} not found` };
      clearSubagentRun(dataDir, id);
      clearTurnCheckpoint(dataDir, `session-${id}`);
      activeRuns.get(id)?.controller.abort(new Error("session finished"));
      activeRuns.delete(id);
      notifyActive(deps);
      compactions.cancel(`session-${id}`);
      const ok = deleteSession(dataDir, id);
      return { action, id, text: ok ? `Session ${id} deleted.` : `Session ${id} not found.` };
    }

    default:
      return { action, error: `unknown action: ${action}` };
  }
}
