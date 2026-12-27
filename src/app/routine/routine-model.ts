import type { ModelMessage, Tool } from "ai";
import { log } from "../../logger.js";
import { withFallback } from "../../llm/fallback.js";
import { resolveMaxIterations, runOnce } from "../../llm/loop.js";
import { canChooseRoutineProfile } from "../../routine/jobs.js";
import { describeSchedule, type RoutineRegistry } from "../../routine/registry.js";
import { finishRoutineCall, resumeRoutineMessages, saveRoutineCall, saveRoutineSession } from "../../routine/sessions.js";
import type { RoutineSession } from "../../routine/sessions.js";
import { loadRoutineJobs } from "../../routine/store.js";
import { routineTitle, routineTitleCode } from "../../routine/title.js";
import { currentRunScope, turnClosed } from "../../tools/run-scope.js";
import type { ProviderFor } from "../turn/turn.js";
import type { RoutineModelChoice } from "./routine-types.js";

const ROUTINE_LOG_HINT =
  "You finished without recording this run's outcome. Call `routine log` now with your own name, " +
  "status \"success\" or \"failed\", and a short summary of what happened and what remains open. " +
  "Do not repeat work or call `send_message` again.";

interface RoutineModelRunDeps {
  observe?: import("../../llm/fallback.js").ModelObserver | undefined;
  createProviderFor: ProviderFor;
  dataDir?: string;
  session?: RoutineSession;
  /** Test seam: defaults to `runOnce`. */
  runOnce?: typeof runOnce;
}

/** One completion through the shared retry+fallback chain. `choose` is read again on every observed
 *  attempt, because a persisted retry can start after the profile changed. */
export async function runRoutineModel(
  choose: () => RoutineModelChoice,
  system: string,
  userMessage: string,
  tools: Record<string, Tool>,
  deps: RoutineModelRunDeps,
  signal?: AbortSignal,
): Promise<string> {
  const run = deps.runOnce ?? runOnce;
  // Only the first request needs the new utterance. Retries resume its saved messages.
  let queued = deps.session?.messages !== undefined && userMessage !== deps.session.userMessage;
  const toReasoning = (level: string | undefined) => level === undefined || level === "provider-default"
    ? undefined
    : (level as "low" | "medium" | "high" | "none" | "minimal" | "xhigh");
  const chain = <T>(attempt: (model: string, level: ReturnType<typeof toReasoning>, contextWindow: number | undefined) => Promise<T>, preferred?: string) => {
    const execute = async () => {
      const chosen = choose();
      if (chosen.modelError !== undefined) throw new Error(chosen.modelError);
      const model = chosen.model.trim();
      const fallback = chosen.fallback.trim();
      if (model === "" || model === "(no model)") throw new Error("no model configured");
      return withFallback({
        primary: preferred === fallback && fallback !== "" ? fallback : model,
        ...(fallback !== "" ? { fallback } : {}),
        ...(signal !== undefined ? { signal } : {}),
        run: (m) => m === model
          ? attempt(m, toReasoning(chosen.reasoning), chosen.contextWindowOverride ?? undefined)
          : attempt(m, toReasoning(chosen.fallbackReasoning ?? chosen.reasoning), chosen.fallbackContextWindowOverride ?? undefined),
      });
    };
    return deps.observe !== undefined ? deps.observe(execute, signal) : execute();
  };
  const result = await chain(async (m, level, contextWindow) => {
    const session = deps.session;
    const messages = session?.messages === undefined
      ? [{ role: "user" as const, content: userMessage }]
      : resumeRoutineMessages(session);
    if (queued) {
      messages.push({ role: "user", content: userMessage });
    }
    const scope = currentRunScope();
    const maxSteps = resolveMaxIterations();
    const r = await run({
      stopWhen: ({ steps }) => steps.length >= maxSteps || turnClosed(scope?.sendRef) || scope?.voice?.ending === true,
      model: deps.createProviderFor(m).model,
      system,
      messages,
      tools,
      contextWindow,
      ...(level !== undefined ? { reasoning: level } : {}),
      ...(session !== undefined && deps.dataDir !== undefined ? {
        onModelCall: (request) => {
          queued = false;
          session.messages = request.messages;
          session.calls = [];
          saveRoutineSession(deps.dataDir!, session);
        },
        onToolStart: (call) => saveRoutineCall(deps.dataDir!, session, call),
        onToolEnd: (output) => finishRoutineCall(deps.dataDir!, session, output),
      } : {}),
      ...(signal !== undefined ? { abortSignal: signal } : {}),
    });
    if (session?.report && !session.report.summary) {
      const called = new Set((r.steps ?? []).flatMap((step) => step.toolCalls.map((call) => call.toolName)));
      if (called.size) session.report.tools = [...called].slice(0, 12);
    }
    return scope?.sendRef.stagedText ?? r.text;
  });
  if (result.usedFallback) log.info(`[routine] fallback model "${result.model}"`);

  const scope = currentRunScope();
  const session = deps.session;
  const routineTool = tools["routine"];
  const report = scope?.routineReport;
  if (report !== undefined && report.status === undefined && scope?.voice?.connected !== true && session !== undefined && routineTool !== undefined) {
    const messages: ModelMessage[] = session.messages === undefined
      ? [{ role: "user", content: userMessage }]
      : resumeRoutineMessages(session);
    if ((session.calls?.length ?? 0) === 0 && result.result.trim() !== "") {
      messages.push({ role: "assistant", content: result.result });
    }
    messages.push({ role: "user", content: ROUTINE_LOG_HINT });
    // Every tool stays declared so the run's cached prefix still matches; only the log can act.
    const logTools = Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, name === "routine"
      ? tool
      : { ...tool, execute: async () => ({ error: "Only `routine log` is available now." }) } as Tool]));
    await chain((m, level, contextWindow) => run({
      stopWhen: ({ steps }) => steps.length >= 2 || report.status !== undefined,
      model: deps.createProviderFor(m).model,
      system,
      messages,
      tools: logTools,
      contextWindow,
      ...(level !== undefined ? { reasoning: level } : {}),
      ...(deps.dataDir !== undefined ? {
        onModelCall: (request) => {
          session.messages = request.messages;
          session.calls = [];
          saveRoutineSession(deps.dataDir!, session);
        },
        onToolStart: (call) => saveRoutineCall(deps.dataDir!, session, call),
        onToolEnd: (output) => finishRoutineCall(deps.dataDir!, session, output),
      } : {}),
      ...(signal !== undefined ? { abortSignal: signal } : {}),
    }), result.model);
  }
  return result.result;
}

export async function routineAgenda(dataDir: string, registry: RoutineRegistry) {
  const jobs = await loadRoutineJobs(dataDir);
  const next = new Map(registry.listStatus().map((job) => [job.name, job.nextRunAt]));
  return jobs.map((job) => {
    const id = job.name ?? "";
    const titleCode = routineTitleCode(id, job.title);
    return {
      id,
      name: routineTitle(id, job.title),
      ...(titleCode !== undefined ? { titleCode } : {}),
      schedule: describeSchedule(job.schedule),
      next: job.paused ? null : next.get(id) ?? null,
      paused: job.paused,
      system: job.system === true,
      ...(job.notifications ? { eventIntervalMs: job.notifications.intervalMs } : {}),
      ...(!job.system && job.sessionId ? { sessionId: job.sessionId } : {}),
      ...(canChooseRoutineProfile(job) ? { modelProfile: job.profile ?? "" } : {}),
      ...(job.prompt.trim() ? { prompt: job.prompt.trim() } : {}),
    };
  });
}
