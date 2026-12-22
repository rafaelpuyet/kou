import type { ModelMessage, Tool } from "ai";
import { log } from "../../logger.js";
import { withFallback } from "../../llm/fallback.js";
import { resolveMaxIterations, runOnce } from "../../llm/loop.js";
import { describeSchedule, type RoutineRegistry } from "../../routine/registry.js";
import { finishRoutineCall, resumeRoutineMessages, saveRoutineCall, saveRoutineSession } from "../../routine/sessions.js";
import type { RoutineSession } from "../../routine/sessions.js";
import { loadRoutineJobs } from "../../routine/store.js";
import { routineTitle, routineTitleCode } from "../../routine/title.js";
import { currentRunScope, turnClosed } from "../../tools/run-scope.js";
import type { ProviderFor } from "../turn/turn.js";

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
  /** Fallback for the run's model (a profile's fallback). */
  fallback?: string;
  /** Reasoning level for the primary and the fallback of the run's profile. */
  reasoning?: string;
  fallbackReasoning?: string;
}

/** One completion through the shared retry+fallback chain, with the profile's fallback. */
export async function runRoutineModel(
  primary: string,
  system: string,
  userMessage: string,
  tools: Record<string, Tool>,
  deps: RoutineModelRunDeps,
  signal?: AbortSignal,
): Promise<string> {
  const base = (primary ?? "").trim();
  if (base === "" || base === "(no model)") throw new Error("no model configured");
  const run = deps.runOnce ?? runOnce;
  // Only the first request needs the new utterance. Retries resume its saved messages.
  let queued = deps.session?.messages !== undefined && userMessage !== deps.session.userMessage;
  const fb = deps.fallback !== undefined ? deps.fallback.trim() : "";
  const toReasoning = (level: string | undefined) => level === undefined || level === "provider-default"
    ? undefined
    : (level as "low" | "medium" | "high" | "none" | "minimal" | "xhigh");
  const reasoning = toReasoning(deps.reasoning);
  const fallbackReasoning = toReasoning(deps.fallbackReasoning ?? deps.reasoning);
  const result = await withFallback({
    observe: deps.observe,
    primary: base,
    ...(fb !== "" ? { fallback: fb } : {}),
    ...(signal !== undefined ? { signal } : {}),
    run: async (m, attempt) => {
      const level = attempt.isFallback ? fallbackReasoning : reasoning;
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
    },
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
    await withFallback({
      observe: deps.observe,
      primary: result.model,
      ...(fb !== "" ? { fallback: fb } : {}),
      ...(signal !== undefined ? { signal } : {}),
      run: async (m, attempt) => run({
        stopWhen: ({ steps }) => steps.length >= 2 || report.status !== undefined,
        model: deps.createProviderFor(m).model,
        system,
        messages,
        tools: logTools,
        ...(attempt.isFallback && fallbackReasoning !== undefined ? { reasoning: fallbackReasoning } : reasoning !== undefined ? { reasoning } : {}),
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
      }),
    });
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
      ...(job.prompt.trim() ? { prompt: job.prompt.trim() } : {}),
    };
  });
}
