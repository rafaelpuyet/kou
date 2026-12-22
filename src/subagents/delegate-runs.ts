import { randomUUID } from "node:crypto";
import type { CompactionJob } from "../agent/preflight.js";
import { resolveMaxIterations } from "../llm/loop.js";
import { UNCERTAIN_TOOL_NOTE } from "../llm/resume.js";
import { fork } from "../session/forks.js";
import { defaultSessionId } from "../session/sessions.js";
import { appendMessages, loadTranscript, type TranscriptMessage } from "../session/store.js";
import {
  createTurnCheckpointStore,
  loadSubagentCheckpoint,
  TurnCheckpointController,
} from "../session/turn-checkpoints.js";
import {
  incrementRuns,
  saveSubagentRun,
  setSessionError,
  updateSessionState,
  type AgentSession,
  type SubagentRun,
} from "./sessions.js";
import { currentRunScope, withProviderSessionKey, withWorkerScope } from "../tools/run-scope.js";
import { DELEGATE_TASK_DEFAULT_MAX_OUTPUT_CHARS, DELEGATION_SYSTEM, filterDelegateTaskTools } from "./delegate-tools.js";
import type { DelegateTaskDeps } from "./delegate-tools.js";
import { activeRuns, compactions, stopping } from "./delegate-state.js";
import type { SubagentOutcome } from "./pool.js";

// --- Run one worker round in a session (no delivery) ---

export async function runWorkerRound(
  dataDir: string,
  session: AgentSession,
  run: SubagentRun,
  deps: DelegateTaskDeps,
  controller: AbortController,
  resuming: boolean,
): Promise<SubagentOutcome | undefined> {
  const agentId = `session-${session.id}`;
  const maxChars = DELEGATE_TASK_DEFAULT_MAX_OUTPUT_CHARS;
  const forkRun = deps.forkFn ?? fork;
  let compact: CompactionJob | undefined;
  const owningChatSessionId =
    run.parentSessionId ?? currentRunScope()?.chatSessionId ?? deps.profileAgentId ?? defaultSessionId(dataDir);
  const approver = deps.approverFor?.(owningChatSessionId, controller.signal);
  const workerCapabilities = deps.capabilitiesFor?.(session.profile);

  try {
    const pending = compactions.pending(agentId);
    if (pending !== undefined) await pending;
    if (controller.signal.aborted) return undefined;
    setSessionError(dataDir, session.id, "");

    const task = run.task;
    if (!run.taskStored) {
      const last = resuming ? (await loadTranscript(dataDir, agentId)).at(-1) : undefined;
      const already = last?.role === "user" && last.content === task;
      if (!already) {
        await appendMessages(dataDir, agentId, [{ role: "user", content: task, at: new Date().toISOString() }]);
      }
      run.taskStored = true;
      saveSubagentRun(dataDir, run);
    }
    if (controller.signal.aborted) return undefined;
    const save = async (messages: TranscriptMessage[]) => {
      if (messages.length && !controller.signal.aborted) await appendMessages(dataDir, agentId, messages);
    };
    // Chat subagents use the turn pipeline. Routine subagents use a fork.
    let text = "";
    if (deps.handleTurn) {
      const store = createTurnCheckpointStore(dataDir);
      const loaded = loadSubagentCheckpoint(dataDir, agentId);
      const resumedCheckpoint = loaded !== undefined && loaded.turnId === run.runId;
      if (loaded !== undefined && !resumedCheckpoint) store.clear(agentId);
      const state = resumedCheckpoint && loaded !== undefined
        ? loaded
        : {
            version: 1 as const,
            turnId: run.runId,
            owner: "subagent" as const,
            sessionId: agentId,
            channel: "subagent",
            user: "me",
            id: run.runId,
            text: task,
            userMessageStored: true,
            calls: [],
          };
      const checkpoint = new TurnCheckpointController(store, state);
      if (resumedCheckpoint) checkpoint.markResumed();
      checkpoint.start();
      const resume = resumedCheckpoint && state.messages !== undefined
        ? {
            messages: state.messages,
            calls: state.calls,
            ...(state.delivery !== undefined ? { delivery: state.delivery } : {}),
          }
        : undefined;
      const ctx = {
        sessionId: agentId,
        chatSessionId: owningChatSessionId,
        signal: controller.signal,
        userMessageStored: true,
        ...(session.profile !== undefined ? { profile: session.profile } : {}),
        ...(approver !== undefined ? { approver } : {}),
        afterClose: (job: CompactionJob) => { compact = job; },
        onMessages: save,
        checkpoint,
        ...(resume !== undefined ? { resume } : {}),
      };
      try {
        const result = await withWorkerScope(
          () => deps.handleTurn!(task, ctx),
          {
            runId: `subagent-${randomUUID()}`,
            profile: session.profile ?? "",
            chatSessionId: owningChatSessionId,
            ...(workerCapabilities !== undefined ? { capabilities: workerCapabilities } : {}),
            ...(approver !== undefined ? { approver } : {}),
            signal: controller.signal,
          },
        );
        text = result?.text ?? "";
      } finally {
        if (controller.signal.reason === stopping) checkpoint.keepForResume();
        else checkpoint.stop();
      }
    } else {
      createTurnCheckpointStore(dataDir).clear(agentId);
      const history = await loadTranscript(dataDir, agentId);
      if (resuming) {
        history.push({ role: "user", content: UNCERTAIN_TOOL_NOTE, at: new Date().toISOString() });
      }
      const activeTools = filterDelegateTaskTools(deps.activeTools);
      const system = await deps.buildSystem?.(Object.keys(activeTools), session.profile) ?? "";
      const fullSystem = [system, DELEGATION_SYSTEM].filter((s) => s.trim() !== "").join("\n\n");
      const result = await withWorkerScope(
        () => withProviderSessionKey(`worker:${agentId}`, () => forkRun(history, {
          onToolStep: async (messages: TranscriptMessage[]) => {
            await save(messages);
            history.push(...messages);
          },
          system: fullSystem,
          activeTools,
          ...(session.profile !== undefined ? { profile: session.profile } : {}),
          timeoutMs: 0,
          maxSteps: resolveMaxIterations(),
          maxOutputTokens: Math.max(1, Math.ceil(maxChars / 4)),
          abortSignal: deps.abortSignal === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, deps.abortSignal]),
        })),
        {
          runId: `subagent-${randomUUID()}`,
          profile: session.profile ?? "",
          chatSessionId: owningChatSessionId,
          ...(workerCapabilities !== undefined ? { capabilities: workerCapabilities } : {}),
          ...(approver !== undefined ? { approver } : {}),
          signal: controller.signal,
        },
      );
      text = result?.text ?? "";
    }

    if (controller.signal.aborted) return undefined;
    if (compact !== undefined && activeRuns.get(session.id)?.controller === controller) {
      compactions.start(agentId, compact);
    }
    if (text.trim() !== "") incrementRuns(dataDir, session.id);
    updateSessionState(dataDir, session.id, "idle");
    return { id: session.id, goal: run.goal || task, ok: true, result: text };
  } catch (err) {
    // A run cut by `send` or `finish` is not a failure: the session already has a
    // newer run (or no longer exists), and writing an error here would stain it.
    if (controller.signal.aborted) return undefined;
    const msg = err instanceof Error ? err.message : String(err);
    setSessionError(dataDir, session.id, msg);
    updateSessionState(dataDir, session.id, "idle");
    return { id: session.id, goal: run.goal || run.task, ok: false, result: msg };
  }
}
