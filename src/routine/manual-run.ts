import { log } from "../logger.js";
import { buildRoutineUserMessage, effectiveRoutineProfile, ROUTINE_CHAT_LIMIT, routineEmptyOutputReason, routineSessionDestination, routineSkillConfigReader, routineSkillResolver, resolveRoutineSkills } from "./jobs.js";
import type { RoutineSkillConfigReader, RoutineSkillResolver } from "./jobs.js";
import { transcriptWhen } from "../temporal.js";
import { readConversation, type ConversationEntry } from "../session/conversation.js";
import { loadState, formatStateForPrompt } from "./state.js";
import type { RoutineJobRecord } from "./store.js";
import { parseWakeGate, defaultScriptRunner, authorizedScriptRunner } from "./runner.js";
import { truncate } from "../tools/context/context.js";
import { appendExecution, buildDreamingEvidence } from "./executions.js";
import { DREAMING_NAME } from "./defaults.js";
import { activeRoutineSession, beginRoutineSession, endManualRoutine, saveRoutineSession, startManualRoutine } from "./sessions.js";
import type { RoutineSession } from "./sessions.js";
import type { RoutineJobToolDeps } from "./tool-schema.js";
import { errorMessage } from "./tool-helpers.js";

export interface ManualRoutineRunResult {
  ok: boolean;
  error?: string;
  skipped?: boolean;
  skipReason?: string;
  executed?: string;
  output?: string;
  message?: string;
  silent?: boolean;
  prompt?: string;
}

/** Runs a routine on demand from chat, or resumes the manual session a restart left active. */
export async function runManualRoutine(
  deps: RoutineJobToolDeps,
  current: RoutineJobRecord,
  resume?: RoutineSession,
): Promise<ManualRoutineRunResult> {
  const name = (current.name ?? "").trim();
  const startedAt = new Date().toISOString();
  const boundSession = routineSessionDestination(deps.dataDir, current.sessionId);
  const origin = { job: name, startedAt, sessionId: boundSession };
  const profile = effectiveRoutineProfile(deps.dataDir, current);
  const modelError = current.noAgent === true ? undefined : deps.getModelError?.(profile);
  if (modelError !== undefined) {
    const skipReason = `${name} did not run: ${modelError}`;
    await appendExecution(deps.dataDir, { ...origin, endedAt: new Date().toISOString(), ok: false, skipReason });
    return { ok: false, skipped: true, skipReason };
  }
  if (resume === undefined && deps.recoverSessions && activeRoutineSession(deps.dataDir, name) !== undefined) {
    return { ok: false, error: `"${name}" already has a running or interrupted session.` };
  }
  if (deps.recoverSessions && !startManualRoutine(deps.dataDir, name)) {
    return { ok: false, error: `"${name}" is already running.` };
  }
  try {
    const session = resume ?? (deps.recoverSessions ? beginRoutineSession(deps.dataDir, name, current, "manual") : undefined);
    const save = (): void => { if (session !== undefined) saveRoutineSession(deps.dataDir, session); };
    const complete = async (result: "returned" | "silent" | "model_skipped") => {
      if (session !== undefined) { session.phase = "complete"; save(); }
      await appendExecution(deps.dataDir, { ...origin, endedAt: new Date().toISOString(), ok: true, result, summary: session?.report?.summary })
        .catch(err => log.error(`[routine] failed to record manual run of ${name}`, err));
    };
    const recordFailure = async (error: string, failureKind: "runtime" | "task" = "runtime"): Promise<ManualRoutineRunResult> => {
      const summary = session?.report?.summary;
      if (session !== undefined) { session.phase = "complete"; save(); }
      await appendExecution(deps.dataDir, {
        ...origin, endedAt: new Date().toISOString(), ok: false, error, failureKind,
        ...(summary !== undefined ? { summary } : {}),
      });
      return { ok: false, error };
    };

    const cwd = deps.workdirRoot ?? process.cwd();

    // Run the script (if any), unless an interrupted session already ran it or was mid-run.
    let scriptOutput: string | undefined = resume?.scriptOutput;
    let scriptFailed = resume?.scriptFailed ?? false;
    const script = (current.script ?? "").trim();
    if (resume !== undefined && resume.phase === "script_running") {
      scriptOutput = "The process stopped while the routine script was running. Its effects are unknown; inspect them before deciding what to do. Do not run it again blindly.";
    } else if (script !== "" && (resume === undefined || resume.phase === "new")) {
      const runner = authorizedScriptRunner(deps.policy, defaultScriptRunner());
      const timeoutMs = 0;
      try {
        if (session !== undefined) { session.phase = "script_running"; save(); }
        const res = await runner(script, { cwd, timeoutMs });
        if (res.exitCode === 0) {
          scriptOutput = res.stdout;
        } else {
          scriptFailed = true;
          const detail = (res.stderr || res.stdout).trim();
          scriptOutput = `Script failed (exit ${res.exitCode})${detail !== "" ? `:\n${truncate(detail, 2000)}` : ""}`;
        }
        if (session !== undefined) { session.phase = "script_done"; session.scriptOutput = scriptOutput; session.scriptFailed = scriptFailed; save(); }
      } catch (err: unknown) {
        return recordFailure(`${name} failed: (script) ${(err as Error).message}`);
      }
    }

    // noAgent: deliver script output directly.
    const isAgentJob = current.noAgent !== true;
    if (!isAgentJob) {
      const out = (scriptOutput ?? "").trim();
      if (scriptFailed) return recordFailure(`${name} failed: ${out}`);
      if (out === "") { await complete("silent"); return { ok: true, silent: true, output: "", message: "script produced no output" }; }
      if (!parseWakeGate(out).wake) {
        await complete("silent");
        return { ok: true, silent: true, output: "", message: "wake gate suppressed output" };
      }
      await complete("returned");
      return { ok: true, executed: name, output: out, message: `script-only output` };
    }

    // Wake gate for hybrid/agent jobs.
    let hybridPrompt: string | undefined;
    let hybridSkills: string[] | undefined;
    if (script !== "" && !scriptFailed && resume?.phase !== "script_running") {
      const gate = parseWakeGate(scriptOutput ?? "");
      if (!gate.wake) {
        await complete("model_skipped");
        return { ok: true, silent: true, output: "", message: "wake gate: agent skipped" };
      }
      if (gate.prompt !== undefined) hybridPrompt = gate.prompt;
      if (gate.skills !== undefined) hybridSkills = gate.skills;
    }

    const executor = deps.execute;
    const resolver: RoutineSkillResolver = routineSkillResolver(deps);
    const configReader: RoutineSkillConfigReader = routineSkillConfigReader(deps);

    const effectiveSkills = hybridSkills ?? current.skills;
    const effectivePrompt = hybridPrompt ?? current.prompt;
    const resolvedSkills = await resolveRoutineSkills(effectiveSkills, resolver, configReader);
    const temporal = await transcriptWhen(deps.dataDir, boundSession).catch(() => undefined);
    // The preview and the manual run see the same chat a scheduled run sees: the person's, not
    // this run's ephemeral transcript.
    let chat: ConversationEntry[] = [];
    try {
      chat = readConversation(deps.dataDir, boundSession, ROUTINE_CHAT_LIMIT);
    } catch {
      chat = [];
    }

    let stateBlock = "";
    if (name !== "") {
      const stateData = await loadState(deps.dataDir, name);
      stateBlock = formatStateForPrompt(stateData.entries);
    }

    const effectiveJob = hybridPrompt !== undefined || hybridSkills !== undefined
      ? { ...current, prompt: effectivePrompt, skills: effectiveSkills }
      : current;
    const evidence = current.system === true && name === DREAMING_NAME
      ? await buildDreamingEvidence(deps.dataDir) : undefined;
    // A resumed run keeps its original assignment so it continues its saved messages.
    const resumedAssignment = resume?.messages !== undefined ? resume.userMessage : undefined;
    const userMessage = resumedAssignment ?? buildRoutineUserMessage(
      effectiveJob,
      resolvedSkills,
      {
        manual: true,
        ...(chat.length > 0 ? { chat } : {}),
        ...(scriptOutput !== undefined ? { scriptOutput } : {}),
        ...(temporal !== undefined ? { temporal } : {}),
        ...(stateBlock !== "" ? { stateBlock } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(evidence !== undefined ? { dreaming: true } : {}),
      },
    );
    let res = "";
    if (executor) {
      if (session !== undefined) { session.phase = "model"; session.userMessage = userMessage; save(); }
      try {
        res = await executor(current, userMessage, session !== undefined ? { session } : undefined);
      } catch (error) {
        await recordFailure(errorMessage(error));
        throw error;
      }
    }
    const report = session?.report;
    if (report?.status === "failed") {
      return recordFailure(`${name} failed: ${report.summary?.trim() || "The routine reported a failed run without a summary."}`, "task");
    }
    const empty = routineEmptyOutputReason(res);
    if (empty !== undefined) return recordFailure(`${name} failed: ${empty}`, "task");
    if (report !== undefined && report.status === undefined) {
      return recordFailure(`${name} failed: The routine finished without recording its outcome via routine log.`, "task");
    }
    await complete("returned");
    return {
      ok: true,
      executed: name,
      output: res,
      message: `executed with model: ${deps.modelNameFor?.(profile) ?? deps.mainModel ?? ""}`,
      prompt: userMessage,
    };
  } finally {
    if (deps.recoverSessions) endManualRoutine(deps.dataDir, name);
  }
}

