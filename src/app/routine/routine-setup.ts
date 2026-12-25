import { awaitingHistory, pendingOneShots, recoverOneShots } from "../../routine/one-shot.js";
import type { Tool } from "ai";
import { channelPreApprover } from "../../gateway/channel.js";
import { systemChannelOf } from "../../gateway/index.js";
import { log } from "../../logger.js";
import { profileDir } from "../../memory/loader.js";
import { withDb } from "../../storage/database.js";
import { JOURNAL_CLOSE_NAME } from "../../routine/defaults.js";
import { routineSessionDestination } from "../../routine/jobs.js";
import { RoutineRegistry } from "../../routine/registry.js";
import { recoverableRoutineSession, syncRoutineRegistry } from "../../routine/runner.js";
import type { RoutineRunnerDeps } from "../../routine/runner.js";
import { latestRoutineSession, listActiveRoutineSessions, saveRoutineSession } from "../../routine/sessions.js";
import { deleteRoutineJob, ensureInternalRoutineJobs, loadRoutineJobs, routineJobVersion } from "../../routine/store.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import { runManualRoutine } from "../../routine/tool.js";
import type { RoutineJobToolDeps } from "../../routine/tool.js";
import { defaultSessionId, recordNotice, recordTurn } from "../../session/index.js";
import { SKILL_TOOL, skillTool } from "../../skills/index.js";
import { resumeSubagentRuns } from "../../subagents/delegate-task.js";
import type { SubagentRun } from "../../subagents/sessions.js";
import { CODEMODE_TOOL_NAME } from "../../tools/codemode/constants.js";
import { createCodemodeTool } from "../../tools/codemode/index.js";
import { createBaseTools, createDelegateTaskTool } from "../../tools/registry.js";
import { startTodoFollowup } from "../../tools/todo/todo-followup.js";
import type { TodoFollowupScheduler } from "../../tools/todo/todo-followup.js";
import { createClassifyTool } from "../../tools/classify.js";
import { EPHEMERAL_SESSION_ID } from "../config.js";
import { createRoutineExecutor, createNativeRoutines, journalSchedule } from "./routine-jobs.js";
import { createNotificationRuntime } from "./routine-notifications.js";
import { createRoutineSubagentSystemBuilder, createRoutineSystemBuilder } from "./routine-prompts.js";
import { createRoutineNotify, previousDay, withoutRoutineTools } from "./routine-tools.js";
import { createTodoReviewer } from "../todo-review.js";
import type { RoutineDeps, RoutineModelChoice } from "./routine-types.js";

export async function setupRoutine(deps: RoutineDeps): Promise<RoutineRegistry> {
  const { dataDir, policy, processes, browser, browserHandoff, computer, memoryLimits, skillsDirs, routineExecRef, routineSyncRef, mcpCatalog, forkFn, createProviderFor, getModel, getModelError, enqueueJournal, channels, memoryDir } = deps;
  const modelFor = (profile?: string): RoutineModelChoice => {
    if (deps.resolveModel !== undefined) return deps.resolveModel(profile);
    const error = getModelError(profile);
    return { model: getModel(), fallback: "", ...(error !== undefined ? { modelError: error } : {}), ...(deps.capabilities !== undefined ? { capabilities: deps.capabilities } : {}) };
  };
  const routineMemoryOpts = {
    ...(memoryDir !== undefined && memoryDir !== "" ? { memoryDir } : {}),
  };
  const routineMemoryRoot = profileDir(dataDir);
  const workdirRoot = deps.workdirRoot;
  const notificationCollectors = new RoutineRegistry({ tickMs: 1000, collectorDir: dataDir });
  const notificationStop = new AbortController();
  const todoReviewStop = new AbortController();
  let todoFollowup: TodoFollowupScheduler | undefined;
  const jobSessions = new Map<string, string | undefined>();
  const journalProfile = () => modelFor().profile ?? "default";
  const routine = new RoutineRegistry({
    dataDir,
    journalReady: journalSchedule(dataDir, () => deps.health?.isDown(journalProfile()) ?? false),
    afterRun: (name) => {
      if (name !== JOURNAL_CLOSE_NAME) deps.afterRun?.(routineSessionDestination(dataDir, jobSessions.get(name)));
    },
    onStop: () => {
      notificationCollectors.stop();
      routine.track(notificationCollectors.drain());
      notificationStop.abort();
      todoFollowup?.stop();
      todoReviewStop.abort();
    },
  });
  try {
    const pushCh = channels.find((c) => c.name === "push");
    const systemChannel = deps.systemChannel ?? systemChannelOf(channels.map((channel) => channel.name));
    const promptDeps = {
      dataDir,
      skillsDirs,
      memoryLimits,
      modelFor,
      getModel,
      ...(memoryDir !== undefined ? { memoryDir } : {}),
      ...(workdirRoot !== undefined ? { workdirRoot } : {}),
    };
    const buildRoutineSubagentSystem = createRoutineSubagentSystemBuilder(promptDeps);
    const buildRoutineSystem = createRoutineSystemBuilder(promptDeps);
    const [getRoutineTools, getRoutineCore] = (() => {
      const base = createBaseTools({
        dataDir,
        startCall: deps.startCall,
        agentId: EPHEMERAL_SESSION_ID,
        policy,
        processes,
        browser,
        ...(browserHandoff !== undefined ? { browserHandoff } : {}),
        computer,
        memoryLimits,
        memoryEmbedder: deps.memoryEmbedder ?? null,
        memoryReranker: deps.memoryReranker ?? null,
        ...(deps.capabilities !== undefined ? { capabilities: deps.capabilities } : {}),
        ...(deps.answerModel !== undefined ? { answerModel: deps.answerModel } : {}),
        routineRecoverSessions: true,
        memoryDir: routineMemoryRoot,
        memoryOpts: routineMemoryOpts,
        requireFreshReadForEdit: true,
        ...(workdirRoot !== undefined ? { workdirRoot } : {}),
        skillsDir: skillsDirs,
        routineExecute: (job, userMessage, opts) => {
          if (routineExecRef.fn === undefined) throw new Error("routine executor not ready");
          return routineExecRef.fn(job, userMessage, opts);
        },
        routineModelError: (profile?: string) => modelFor(profile).modelError,
        ...(deps.profileNames !== undefined ? { routineProfiles: deps.profileNames } : {}),
        ...(deps.resolveProfileId !== undefined ? { routineProfileId: deps.resolveProfileId } : {}),
        routineModelName: (profile?: string) => modelFor(profile).model,
        routineStatus: () => routine.listStatus(),
        routineSync: (records) => routineSyncRef.fn?.(records),
      });
      const core = { ...base, [SKILL_TOOL]: skillTool(skillsDirs, policy) };
      const codemodeCore =
        deps.classify === undefined
          ? core
          : { ...core, classify: createClassifyTool({ dataDir, policy }, deps.classify) };
      const codemode = createCodemodeTool(
        { dataDir, policy },
        { catalog: mcpCatalog, coreTools: () => codemodeCore },
      );
      // Subagents inherit the routine toolset and a prompt without project context or memory.
      const withDelegate = (tools: Record<string, Tool>, channel: string) => ({
        ...tools,
        delegate_task: createDelegateTaskTool(
          { dataDir, policy },
          {
            activeTools: withoutRoutineTools(tools),
            forkFn,
            buildSystem: (names, profile) => buildRoutineSubagentSystem(names, channel, profile),
            ...(deps.profileNames !== undefined ? { profileNames: deps.profileNames } : {}),
            ...(deps.resolveProfileId !== undefined ? { resolveProfileId: deps.resolveProfileId } : {}),
            capabilitiesFor: (profile) => modelFor(profile).capabilities,
            approverFor: (sessionId, signal) => channelPreApprover(channels, sessionId, signal),
          },
        ),
      });
      return [
        () => withDelegate(withoutRoutineTools({ ...core, [CODEMODE_TOOL_NAME]: codemode }), "routine-subagent"),
        () => core,
      ] as const;
    })();
    const executeRoutineJob = createRoutineExecutor({
      ...(deps.health ? { health: deps.health } : {}),
      dataDir,
      ...(memoryDir !== undefined ? { memoryDir } : {}),
      routineMemoryOpts,
      policy,
      channels,
      modelFor,
      getRoutineTools,
      buildSystem: buildRoutineSystem,
      createProviderFor,
      ...(deps.runOnce !== undefined ? { runOnce: deps.runOnce } : {}),
    });
    routineExecRef.fn = executeRoutineJob;

    const nativeRoutines = createNativeRoutines({
      dataDir,
      routineMemoryOpts,
      enqueueJournal,
    });
    // Internal routines predate some installs: ensure they exist before reading the store.
    const backfilledInternals = await ensureInternalRoutineJobs(dataDir);
    if (backfilledInternals.length > 0) log.info(`[routine] added internal routines: ${backfilledInternals.join(",")}`);
    const routineNotify = createRoutineNotify({
      ...(pushCh !== undefined ? { push: pushCh } : {}),
      recordNotice: (text: string, sessionId?: string) => recordNotice(dataDir, sessionId ?? defaultSessionId(dataDir), text),
    });
    const runnerDeps: RoutineRunnerDeps = {
      dataDir,
      ...(workdirRoot !== undefined ? { workdirRoot } : {}),
      recoverSessions: true,
      policy,
      // The gap and the notices live in the profile's conversation; the run stays ephemeral.
      agentId: defaultSessionId(dataDir),
      mainModel: () => getModel(),
      getModelError: (profile?: string) => modelFor(profile).modelError,
      skillsDir: skillsDirs,
      execute: executeRoutineJob,
      stopping: () => notificationStop.signal.aborted,
      notify: routineNotify,
      ...(deps.health ? { retryDelivery: (session, send) => deps.health!.delivery(session, send) } : {}),
      // A message that did not arrive is reported like a turn failure: a card with its outputs on
      // the phone, never technical text or a command.
      reportError: (error) => {
        pushCh?.error?.(error);
      },
    };
    const notifications = createNotificationRuntime({
      dataDir,
      ...(workdirRoot !== undefined ? { workdirRoot } : {}),
      policy,
      mcpCatalog,
      coreTools: getRoutineCore,
      channels,
      ...(deps.gateway !== undefined ? { gateway: deps.gateway } : {}),
      systemChannel,
      runnerDeps,
      collectors: notificationCollectors,
      stopSignal: notificationStop.signal,
    });
    if (deps.gateway !== undefined) {
      deps.gateway.observeResumedTurns?.((checkpoint, result) => notifications.handleResumedTurn(checkpoint, result));
    }
    // The same mirror runs at boot and after every chat mutation: the store stays the source of
    // truth and the plan is rebuilt from it in place.
    const syncRoutineJobs = (records: RoutineJobRecord[]): void => {
      jobSessions.clear();
      for (const job of records) if (job.name !== undefined) jobSessions.set(job.name, job.sessionId);
      const pending = pendingOneShots(dataDir);
      syncRoutineRegistry(routine, records.filter(job => !awaitingHistory(pending, job)), { ...runnerDeps, nativeRoutines });
      notifications.sync(records);
    };
    routineSyncRef.registry = routine;
    routineSyncRef.fn = syncRoutineJobs;
    const records = await loadRoutineJobs(dataDir);
    const pendingHistory = pendingOneShots(dataDir);
    if (pendingHistory.size) await recoverOneShots(dataDir, records);
    for (const job of records) {
      if (awaitingHistory(pendingHistory, job)) continue;
      if (job.schedule.kind !== "once" || job.name === undefined) continue;
      const last = latestRoutineSession(dataDir, job.name);
      if (last?.phase !== "complete" || last.origin === "manual" || !last.definition) continue;
      // A finished task can still need another attempt. Exhausted providers are terminal.
      if (last.report?.status === "failed" && (last.modelFailures ?? 0) < 3) continue;
      await deleteRoutineJob(dataDir, job.name, routineJobVersion(last.definition));
    }
    const scheduledRecords = await loadRoutineJobs(dataDir);
    await notifications.reconcile(scheduledRecords);
    syncRoutineJobs(scheduledRecords);
    const journalJob = scheduledRecords.find(job => job.name === JOURNAL_CLOSE_NAME);
    const created = Date.parse(journalJob?.createdAt ?? "");
    const first = previousDay(new Date(Number.isFinite(created) ? created : Date.now())).end;
    withDb(dataDir, db => {
      db.prepare("INSERT OR IGNORE INTO journal_progress(id,next_day) VALUES(1,?)").run(first.getTime());
      db.prepare("INSERT OR IGNORE INTO server_days VALUES(?)").run(previousDay().end.getTime());
    });
    if (deps.health) deps.health.recovered = profile => {
      if (profile !== journalProfile()) return;
      const due = withDb(dataDir, db => db.prepare(
        "UPDATE journal_progress SET attempts=0, retry_at=NULL WHERE id=1 AND attempts>=3"
      ).run().changes);
      if (due) void routine.tickOnce().catch(error => log.error("[journal] recovery failed", error));
    };
    routine.start();
    const runningNames = new Set(routine.listStatus().map(({ name }) => name));
    for (const job of scheduledRecords) {
      if (job.name === undefined || !runningNames.has(job.name)) continue;
      const pending = recoverableRoutineSession(dataDir, job);
      if (pending !== undefined) {
        void routine.runNow(job.name, { preserveOneShot: pending.origin === "manual" }).catch((err: unknown) => log.error(`[routine] recovery failed: ${String(err)}`));
      }
    }
    // Manual runs interrupted by a restart resume too, including those of paused or
    // deleted routines (the scheduled recovery above only covers jobs in the registry).
    const manualDeps: RoutineJobToolDeps = {
      dataDir,
      recoverSessions: true,
      mainModel: getModel(),
      getModelError: (profile?: string) => modelFor(profile).modelError,
      ...(deps.profileNames !== undefined ? { profileNames: deps.profileNames } : {}),
            ...(deps.resolveProfileId !== undefined ? { resolveProfileId: deps.resolveProfileId } : {}),
      modelNameFor: (profile?: string) => modelFor(profile).model,
      agentId: EPHEMERAL_SESSION_ID,
      ...(workdirRoot !== undefined ? { workdirRoot } : {}),
      skillsDir: skillsDirs,
      policy,
      execute: executeRoutineJob,
      status: () => routine.listStatus(),
      onChange: (updated) => routineSyncRef.fn?.(updated),
    };
    for (const session of listActiveRoutineSessions(dataDir)) {
      if (session.origin !== "manual" || runningNames.has(session.job)) continue;
      const current = scheduledRecords.find((job) => job.name === session.job) ?? session.definition;
      if (current === undefined || current.notifications !== undefined || current.internal === true
        || current.message !== undefined || current.view !== undefined) {
        saveRoutineSession(dataDir, { ...session, phase: "complete" });
        continue;
      }
      routine.track(runManualRoutine(manualDeps, current, session).then(async (result) => {
        if (result.ok && typeof result.output === "string" && result.output.trim() !== "") {
          const destination = routineSessionDestination(dataDir, current.sessionId);
          await recordTurn(dataDir, destination, [{
            role: "user",
            name: "routine",
            content: `[routine:${session.job} @ ${new Date().toISOString()}] Recovered manual result: ${result.output}`,
          }]).catch(() => undefined);
        }
      }).catch((err: unknown) => log.error(`[routine] manual recovery failed: ${err instanceof Error ? err.message : String(err)}`)));
    }
    // Routine subagents left in flight by a previous process continue on the fork path,
    // detached from the parent (routine-owned runs never notify a parent).
    const resumeRoutineSubagents = (
      match: (run: SubagentRun) => boolean,
      tools: Record<string, Tool>,
      channel: string,
    ): number =>
      resumeSubagentRuns(
        dataDir,
        {
          dataDir,
          forkFn,
          activeTools: withoutRoutineTools(tools),
          buildSystem: (names, profile) => buildRoutineSubagentSystem(names, channel, profile),
          ...(deps.profileNames !== undefined ? { profileNames: deps.profileNames } : {}),
            ...(deps.resolveProfileId !== undefined ? { resolveProfileId: deps.resolveProfileId } : {}),
          capabilitiesFor: (profile) => modelFor(profile).capabilities,
          approverFor: (sessionId, signal) => channelPreApprover(channels, sessionId, signal),
        },
        match,
      );
    const resumedRoutine = resumeRoutineSubagents(
      (run) => run.routineOwned,
      getRoutineTools(),
      "routine-subagent",
    );
    if (resumedRoutine > 0) {
      log.info(`[subagent] resumed ${resumedRoutine} routine run(s) in flight`);
    }
    const todoReview = createTodoReviewer({
      dataDir,
      policy,
      channels,
      modelFor,
      getRoutineTools,
      buildSystem: buildRoutineSystem,
      createProviderFor,
      notify: routineNotify,
      signal: todoReviewStop.signal,
      ...(deps.runOnce !== undefined ? { runOnce: deps.runOnce } : {}),
    });
    todoFollowup = startTodoFollowup({
      dataDir,
      channel: systemChannel,
      user: "me",
      schedule: todoReview,
    });
    log.info(
      `[routine] active jobs: ${routine.listStatus().map((s) => s.name).join(",") || "none"} ` +
        `(fresh session, delivery to channels)`,
    );
  } catch (err) {
    todoFollowup?.stop();
    todoReviewStop.abort();
    // ERROR, not a shrug: this catch wraps the executor/toolset wiring too, so a real bug
    // here means NO scheduled job will ever run while the daemon looks healthy.
    log.error(
      `[routine] setup failed — scheduled jobs are NOT running: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return routine;
}
