import { appendEvent, recordTurn } from "../session/index.js";
import { readConversation, type ConversationEntry } from "../session/conversation.js";
import { isSilentText } from "../tools/send-message.js";
import type { ChannelDelivery } from "../gateway/channel.js";
import { log } from "../logger.js";
import { transcriptWhen } from "../temporal.js";
import { buildRoutineUserMessage, effectiveRoutineProfile, ROUTINE_CHAT_LIMIT, routineEmptyOutputReason, routineSessionDestination, routineSkillConfigReader, routineSkillResolver, resolveRoutineSkills } from "./jobs.js";
import type { RoutineView } from "./jobs.js";
import { loadState, formatStateForPrompt } from "./state.js";
import type { JobFn } from "./registry.js";
import { loadRoutineJobs, type RoutineJobRecord } from "./store.js";
import { DREAMING_NAME } from "./defaults.js";
import { NO_MODEL_CONFIGURED } from "../app/config.js";
import { beginRoutineSession, saveRoutineSession } from "./sessions.js";
import { buildDreamingEvidence, type RoutineFailureKind } from "./executions.js";
import { defaultScriptRunner, authorizedScriptRunner, parseWakeGate, scriptFailureText, type RoutineScriptResult } from "./script-runner.js";
import { closeScriptFailure, reportScriptFailure } from "./script-failure.js";
import { getMainModel, recoverableRoutineSession, routineFailure } from "./runner-helpers.js";
import type { RoutineExecuteOptions, RoutineRunnerDeps, RoutineRunnerTick } from "./runner-types.js";

const DELIVERY_LABELS: Record<ChannelDelivery, string> = {
  delivered: "Delivered to user",
  queued: "Queued for delivery",
  failed: "Delivery failed",
};

export async function runRoutineTick(
  job: RoutineJobRecord,
  deps: RoutineRunnerDeps,
  opts?: RoutineExecuteOptions,
): Promise<RoutineRunnerTick> {
  const startedAt = new Date();
  const name = job.name ?? "";
  const persist = deps.recoverSessions && name !== "";
  const prior = persist ? recoverableRoutineSession(deps.dataDir, job, opts?.notification) : undefined;
  const dreaming = job.system === true && name === DREAMING_NAME;
  const upgradeDreaming = dreaming && prior !== undefined && (
    (prior.definition !== undefined && prior.definition.prompt !== job.prompt)
    || (prior.userMessage !== undefined && !prior.userMessage.startsWith(`## Routine run\nName: ${JSON.stringify(name)}\n`))
  );
  if (!upgradeDreaming && prior?.definition !== undefined) job = prior.definition;
  const destination = routineSessionDestination(deps.dataDir, job.sessionId);
  const manual = prior?.origin === "manual";
  const session = prior ?? (persist ? beginRoutineSession(deps.dataDir, name, job, "scheduled", opts?.notification) : undefined);
  if (session && opts?.scheduledAt) session.scheduledAt ??= opts.scheduledAt.toISOString();
  const save = (): void => { if (session !== undefined) saveRoutineSession(deps.dataDir, session); };
  const complete = (): void => { if (session !== undefined) { session.phase = "complete"; save(); } };
  const runOpts = session === undefined ? opts : { ...opts, session };
  const tracer = deps.trace ?? ((k, d) => appendEvent(deps.dataDir, k, d));
  const notifier = deps.notify;

  const mirror = async (label: string, text: string): Promise<boolean> => {
    try {
      await recordTurn(deps.dataDir, destination, [{
        role: "user",
        content: `[routine:${name} @ ${new Date().toISOString()}] ${label}: ${text}`,
        name: "routine",
      }]);
      return true;
    } catch {
      return false;
    }
  };

  /** A run failure is not delivered: it stays in the routine log and in the
   * agent conversation, which is who can investigate it. Nobody asked for it then, so
   * it does not take the thread; a delivery that did not go out is another case and does notify. */
  const fail = async (message: string, failureKind: RoutineFailureKind | "delivery" | "waiting" | "script" = "runtime"): Promise<RoutineRunnerTick> => {
    let text = message;
    const stopping = deps.stopping?.() === true;
    const record = () => mirror("Failed", [text, opts?.notificationCase?.trim()].filter(Boolean).join("\n\n"));
    if (failureKind === "script") {
      if (!stopping) await reportScriptFailure({ dataDir: deps.dataDir, job, sessionId: destination, record, wake: deps.wakeAgent });
    } else if (!(await record())) text += `\n${name} could not record the notice`;
    try {
      await tracer(failureKind === "task" ? "routine_failed" : "routine_error", text);
    } catch (err) {
      text += `\n${name} could not record the run event: ${err instanceof Error ? err.message : String(err)}`;
      log.error(`[routine] ${text}`);
    }
    if (failureKind === "task" && session) session.report = { ...session.report, status: "failed" };
    const resumable = opts?.notification === undefined && failureKind !== "script"
      && (failureKind === "waiting" || job.schedule.kind === "once");
    if (manual || failureKind === "task" || (!resumable && !stopping)) complete();
    const summary = session?.report?.summary;
    return { ok: false, silent: false, message: text, delivered: false, failureKind: failureKind === "task" ? "task" : "runtime", ...((session?.modelFailures ?? 0) >= 3 ? { exhausted: true } : {}), ...(summary !== undefined ? { summary } : {}) };
  };

  const deliver = async (body: string, outcome?: "skipped", view?: RoutineView): Promise<RoutineRunnerTick> => {
    const result = await route(body, outcome, view);
    if (session?.report?.summary) result.summary ??= session.report.summary;
    return result;
  };

  const route = async (body: string, outcome?: "skipped", view?: RoutineView): Promise<RoutineRunnerTick> => {
    const silent = job.message === undefined && job.view === undefined && outcome === undefined && isSilentText(body);
    if (silent) {
      await tracer("routine_silent", `[routine:${name}] output was silent`);
      complete();
      return { ok: true, silent: true, message: body, delivered: false };
    }
    if (manual) {
      if (outcome === "skipped") return fail(body);
      if (!(await mirror("Recovered manual result", body))) return fail(`${name} could not record its recovered manual result`);
      complete();
      return { ok: true, silent: true, message: "", delivered: false };
    }
    if (dreaming) {
      if (outcome === "skipped") return fail(body);
      if (!(await mirror("Dreaming note", body))) return fail(`${name} could not record its note`);
      complete();
      return { ok: true, silent: true, message: "", delivered: false };
    }
    let status = "failed" as ChannelDelivery;
    let deliveryError = undefined as string | undefined;
    let deleted = false;
    const send = async (): Promise<boolean> => {
      if ((session?.deliveryFailures ?? 0) > 0) {
        deleted = !(await loadRoutineJobs(deps.dataDir)).some((saved) => saved.name === name);
        if (deleted) return true;
      }
      try {
        if (session !== undefined) { session.phase = "delivering"; session.output = body; save(); }
        const notification = await notifier?.(body, { sessionId: destination, ...(view !== undefined ? { view } : {}) });
        status = notifier === undefined ? "failed" : notification?.status ?? "delivered";
        deliveryError = notification?.error;
      } catch (err) {
        status = "failed";
        deliveryError = err instanceof Error ? err.message : String(err);
      }
      // Nothing went out, so the saved result can be sent again as it is.
      if (status === "failed" && session !== undefined) { session.phase = "output"; save(); }
      return status !== "failed";
    };
    if (deps.retryDelivery !== undefined && session !== undefined) {
      await deps.retryDelivery(session, send).catch((err: unknown) => {
        deliveryError ??= err instanceof Error ? err.message : String(err);
      });
    } else await send();

    if (deleted) {
      complete();
      return { ok: true, silent: true, message: "", delivered: false };
    }
    // The message did not go out and the person was waiting: it is reported with the turn error
    // chat, the same one a failed turn uses, and it stays in the log.
    if (status === "failed") {
      const detail = `${name} delivery failed: ${deliveryError ?? "no delivery confirmed"}`;
      if (!deps.stopping?.()) await deps.reportError?.(routineFailure(detail));
      return { ...(await fail(detail, "delivery")), summary: body };
    }

    const delivered = status === "delivered";
    const queued = status === "queued";
    const label = outcome === "skipped" ? "Skipped" : DELIVERY_LABELS[status];
    let message = body;
    let ok = outcome === undefined && deliveryError === undefined;
    const recorded = await mirror(label, body);
    if (recorded && (job.message !== undefined || job.view !== undefined) && job.context !== undefined && job.context.trim() !== "") {
      await recordTurn(deps.dataDir, destination, [{
        role: "user",
        content: `[context] ${job.context.trim()}`,
        name: "context",
      }]).catch(() => undefined);
    }
    if (!recorded) {
      message = `${name} could not record the notice`;
    }
    if (deliveryError !== undefined) {
      // The message went out: what failed was the log, and it is said with what was delivered in view.
      message = `${name} could not record the notice: ${deliveryError}`;
    }
    try {
      const kind = outcome === "skipped" ? "routine_skip" : ok && recorded ? `routine_${status}` : "routine_error";
      await tracer(kind, ok && recorded ? `[routine:${name}] ${label}` : message);
    } catch (err) {
      ok = false;
      message += `\n${name} could not record the run event: ${err instanceof Error ? err.message : String(err)}`;
      log.error(`[routine] ${message}`);
    }
    if (delivered || queued) {
      complete();
    }
    return { ok: ok && recorded, silent: false, message, delivered, ...(queued ? { queued } : {}) };
  };

  if (prior?.phase === "output" && prior.output !== undefined) {
    const resent = await (job.view !== undefined ? deliver(job.view.title, undefined, job.view) : deliver(prior.output));
    return prior.scheduledAt !== undefined ? { ...resent, scheduledAt: new Date(prior.scheduledAt) } : resent;
  }
  const uncertainScript = prior?.phase === "script_running";
  const uncertainDelivery = prior?.phase === "delivering";
  if (job.message !== undefined || job.view !== undefined) {
    if (uncertainDelivery) {
      const detail = `${name} delivery could not be confirmed after interruption`;
      await deps.reportError?.(routineFailure(detail));
      const result = await fail(detail);
      complete();
      return result;
    }
    if (session !== undefined) { session.output = job.view !== undefined ? job.view.title : job.message!; session.phase = "output"; save(); }
    return job.view !== undefined ? deliver(job.view.title, undefined, job.view) : deliver(job.message!);
  }
  const isAgentJob = job.noAgent !== true || uncertainScript || uncertainDelivery || prior?.scriptFailed === true;
  if (isAgentJob) {
    const profile = effectiveRoutineProfile(deps.dataDir, job);
    const modelError = deps.getModelError?.(profile) ?? (profile === undefined && getMainModel(deps) === "" ? NO_MODEL_CONFIGURED : undefined);
    if (modelError !== undefined) {
      const skipReason = `${name} did not run: ${modelError}`;
      // An interrupted agent run keeps its progress until a model can continue it.
      if (session !== undefined) return { ...(await fail(skipReason, job.noAgent === true || session.phase === "new" ? "runtime" : "waiting")), skipReason };
      return { ...(await deliver(skipReason, "skipped")), skipReason };
    }
  }

  const cwd = deps.workdirRoot ?? process.cwd();

  let scriptOutput: string | undefined = prior?.scriptOutput;
  // Only a run saved by an earlier version continues after its script failed.
  const scriptFailed = prior?.scriptFailed ?? false;
  const script = (job.script ?? "").trim();
  if (uncertainScript) {
    scriptOutput = "The process stopped while the routine script was running. Its effects are unknown; inspect them before deciding what to do. Do not run it again blindly.";
  } else if (script !== "" && (prior === undefined || prior.phase === "new")) {
    const runner = authorizedScriptRunner(deps.policy, deps.runScript ?? defaultScriptRunner());
    const timeoutMs = deps.scriptTimeoutMs ?? 0;
    let res: RoutineScriptResult;
    try {
      if (session !== undefined) { session.phase = "script_running"; save(); }
      res = await runner(script, { cwd, timeoutMs, ...(opts?.signal !== undefined ? { signal: opts.signal } : {}) });
    } catch (err: unknown) {
      return fail(`${name} failed: (script) ${(err as Error).message}`, "script");
    }
    if (res.exitCode !== 0) return fail(`${name} failed: ${scriptFailureText(res)}`, "script");
    scriptOutput = res.stdout;
    closeScriptFailure(deps.dataDir, name);
    if (session !== undefined) { session.phase = "script_done"; session.scriptOutput = scriptOutput; save(); }
  }

  if (!isAgentJob) {
    const out = (scriptOutput ?? "").trim();
    if (out === "") {
      await tracer("routine_silent", `[routine:${name}] no_agent script produced no output`);
      complete();
      return { ok: true, silent: true, message: "", delivered: false };
    }
    // Wake gate applies to no_agent jobs too.
    if (!parseWakeGate(out).wake) {
      await tracer("routine_skip", `[routine:${name}] wake gate: output suppressed`);
      complete();
      return { ok: true, silent: true, message: "", delivered: false };
    }
    return deliver(out);
  }

  // Hybrid/agent wake gate: parse the script output for wake instructions.
  const savedAssignment = upgradeDreaming ? undefined : prior?.userMessage;
  let hybridPrompt: string | undefined;
  let hybridSkills: string[] | undefined;
  if (script !== "" && !scriptFailed) {
    const gate = parseWakeGate(scriptOutput ?? "");
    if (!gate.wake && savedAssignment === undefined) {
      await tracer("routine_skip", `[routine:${name}] wake gate: agent skipped`);
      complete();
      return { ok: true, silent: true, message: "", delivered: false, modelSkipped: true };
    }
    // Hybrid mode: script returns prompt/skills for this run.
    if (gate.prompt !== undefined) hybridPrompt = gate.prompt;
    if (gate.skills !== undefined) hybridSkills = gate.skills;
  }

  // Effective skills/prompt: hybrid overrides take precedence over config.
  const effectiveSkills = hybridSkills ?? job.skills;
  const effectivePrompt = hybridPrompt ?? job.prompt;

  const resolver = routineSkillResolver(deps);
  const configReader = routineSkillConfigReader(deps);
  let resolvedSkills: Awaited<ReturnType<typeof resolveRoutineSkills>>;
  try {
    resolvedSkills = await resolveRoutineSkills(effectiveSkills, resolver, configReader);
  } catch (err: unknown) {
    return fail(`${name} failed: (preflight) ${(err as Error).message}`);
  }

  const temporal = await transcriptWhen(deps.dataDir, destination).catch(() => undefined);
  // What the person already saw, when opening the turn: without this the routine decides blind and repeats.
  let chat: ConversationEntry[] = [];
  try {
    chat = readConversation(deps.dataDir, destination, ROUTINE_CHAT_LIMIT);
  } catch (err) {
    // Without a snapshot the routine runs as before; the turn is not lost for reading the chat.
    log.warn(`[routine] ${name} could not read the chat snapshot: ${String(err)}`);
  }

  const jobName = (job.name ?? "").trim();
  let stateBlock = "";
  if (jobName !== "") {
    const state = await loadState(deps.dataDir, jobName);
    stateBlock = formatStateForPrompt(state.entries);
  }

  // Build with effective prompt/skills for this run (hybrid may override).
  const effectiveJob = hybridPrompt !== undefined || hybridSkills !== undefined
    ? { ...job, prompt: effectivePrompt, skills: effectiveSkills }
    : job;
  const notificationCase = opts?.notificationCase?.trim();
  const evidenceParts = [
    notificationCase !== undefined && notificationCase !== "" ? notificationCase : undefined,
    savedAssignment === undefined && dreaming ? await buildDreamingEvidence(deps.dataDir) : undefined,
  ].filter((part): part is string => part !== undefined);
  const evidence = evidenceParts.length > 0 ? evidenceParts.join("\n\n") : undefined;
  const userMessage = savedAssignment ?? buildRoutineUserMessage(effectiveJob, resolvedSkills, {
    startedAt,
    scheduledAt: session?.scheduledAt ? new Date(session.scheduledAt) : opts?.scheduledAt,
    ...(chat.length > 0 ? { chat } : {}),
    ...(manual ? { manual: true } : {}),
    ...(scriptOutput !== undefined ? { scriptOutput } : {}),
    ...(temporal !== undefined ? { temporal } : {}),
    ...(stateBlock !== "" ? { stateBlock } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(notificationCase !== undefined && notificationCase !== "" ? { notification: true } : {}),
    ...(dreaming ? { dreaming: true } : {}),
  });

  const executor = deps.execute;
  if (!executor) throw new Error("execute handler is required");

  let output: string;
  try {
    if (upgradeDreaming && session !== undefined) {
      session.definition = job;
      const firstAssignment = session.messages?.findIndex((message) => message.role === "user") ?? -1;
      if (firstAssignment >= 0 && session.messages !== undefined) {
        session.messages[firstAssignment] = { role: "user", content: userMessage };
      }
    }
    if (session !== undefined) { session.userMessage = userMessage; session.phase = "model"; save(); }
    const instruction = uncertainDelivery
      ? `${userMessage}\n\nA previous delivery may have completed before interruption. The proposed message was: ${prior?.output ?? ""}\nCheck what the person received before deciding whether to deliver; do not send it twice.`
      : userMessage;
    output = await executor(job, instruction, runOpts);
  } catch (err: unknown) {
    return fail(`${name} failed: ${(err as Error).message}`);
  }

  const report = session?.report;
  if (report?.status === "failed") {
    return fail(`${name} failed: ${report.summary?.trim() || "The routine reported a failed run without a summary."}`, "task");
  }
  const empty = routineEmptyOutputReason(output);
  if (empty !== undefined) return fail(`${name} failed: ${empty}`, "task");
  if (report !== undefined && report.status === undefined) {
    return fail(`${name} failed: The routine finished without recording its outcome via routine log.`, "task");
  }

  if (session !== undefined) { session.output = output; session.phase = "output"; save(); }
  return deliver(output);
}

export function tickResult(r: RoutineRunnerTick) {
  if (r.modelSkipped) return "model_skipped";
  if (r.queued) return "queued";
  if (r.delivered) return "delivered";
  return "silent";
}

export function routineJobFn(job: RoutineJobRecord, deps: RoutineRunnerDeps): JobFn {
  return async (signal, scheduledAt) => {
    const r = await runRoutineTick(job, deps, { signal, ...(scheduledAt !== undefined ? { scheduledAt } : {}) });
    if (r.skipReason !== undefined) return { skipReason: r.skipReason };
    const { summary, scheduledAt: occurrence } = r;
    if (!r.ok && !r.delivered && !r.queued) {
      return { failed: r.failureKind ?? "runtime", error: r.message, exhausted: r.exhausted, summary, occurrence };
    }
    return { result: tickResult(r), summary, occurrence };
  };
}

