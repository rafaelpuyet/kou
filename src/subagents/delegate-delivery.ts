import { appendMessages, loadTranscript } from "../session/store.js";
import { defaultSessionId, getSession as getChatSession } from "../session/sessions.js";
import { currentRunScope } from "../tools/run-scope.js";
import { clearSubagentRun, saveSubagentRun, type AgentSession, type SubagentRun } from "./sessions.js";
import { clearTurnCheckpoint } from "../session/turn-checkpoints.js";
import { subagentResultMessage, subagentResultTag } from "./delivery.js";
import type { SubagentOutcome } from "./pool.js";
import type { DelegateTaskDeps } from "./delegate-tools.js";
import { log } from "../logger.js";

// --- Deliver a finished outcome to the parent ---

function subagentTag(outcome: Pick<SubagentOutcome, "id">, at: string): string {
  return `[subagent-result:${subagentResultTag(outcome, at)}]`;
}

async function transcriptHasTag(dataDir: string, agentId: string, tag: string): Promise<boolean> {
  const messages = await loadTranscript(dataDir, agentId);
  return messages.some((message) => message.content.includes(tag));
}

// --- Deliver a finished outcome to the parent ---

async function deliverOutcome(
  dataDir: string,
  session: AgentSession,
  run: SubagentRun,
  deps: DelegateTaskDeps,
): Promise<boolean> {
  const outcome = run.outcome;
  if (outcome === undefined) return false;
  const at = run.outcomeAt ?? new Date().toISOString();
  const agentId = `session-${session.id}`;
  const tag = subagentTag(outcome, at);
  const notice = subagentResultMessage(outcome, at);
  try {
    try {
      if (deps.handleTurn === undefined || outcome.result.trim() === "" || !outcome.ok) {
        if (!(await transcriptHasTag(dataDir, agentId, tag))) {
          await appendMessages(dataDir, agentId, [notice]);
        }
      }
    } catch (err) {
      log.error(`[subagent] notice persist failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (run.routineOwned) return true;
    const parent =
      run.parentSessionId ?? currentRunScope()?.chatSessionId ?? deps.profileAgentId ?? defaultSessionId(dataDir);
    if (getChatSession(dataDir, parent) === undefined) return true;
    if (await transcriptHasTag(dataDir, parent, tag)) return true;
    if (deps.onResult !== undefined) await deps.onResult(outcome, at, parent);
    else await appendMessages(dataDir, parent, [notice]);
    return true;
  } catch (err) {
    log.error(`[subagent] result handler failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function finishRunDelivery(
  dataDir: string,
  session: AgentSession,
  run: SubagentRun,
  deps: DelegateTaskDeps,
  outcome?: SubagentOutcome,
): Promise<void> {
  if (outcome !== undefined) {
    run.phase = "delivering";
    run.outcome = { id: outcome.id, goal: outcome.goal, ok: outcome.ok, result: outcome.result };
    run.outcomeAt = run.outcomeAt ?? new Date().toISOString();
    saveSubagentRun(dataDir, run);
  }
  if (!await deliverOutcome(dataDir, session, run, deps)) return;
  clearSubagentRun(dataDir, session.id, run.runId);
  clearTurnCheckpoint(dataDir, `session-${session.id}`, run.runId);
}
