import type { Tool } from "ai";
import { channelPreApprover } from "../../gateway/channel.js";
import type { Channel, Gateway } from "../../gateway/index.js";
import { log } from "../../logger.js";
import type { McpCatalogEntry } from "../../mcp/tools.js";
import type { Policy } from "../../tools/policy.js";
import { runCodemodeValue } from "../../tools/codemode/index.js";
import { appendExecution } from "../../routine/executions.js";
import { createNotificationCollector, type NotificationRoutine } from "../../routine/notification-collector.js";
import { getNotificationCase, listDispatchedNotificationCases, markNotificationDispatched, releaseNotificationDispatch } from "../../routine/notification-inbox.js";
import type { NotificationCase, NotificationInboxJob } from "../../routine/notification-inbox.js";
import type { RoutineRegistry } from "../../routine/registry.js";
import { runRoutineTick, tickResult } from "../../routine/runner.js";
import type { RoutineRunnerDeps } from "../../routine/runner.js";
import { listActiveRoutineSessions, notificationSession, saveRoutineSession } from "../../routine/sessions.js";
import { loadRoutineJobs, routineJobVersion } from "../../routine/store.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import { closeScriptFailure, reportScriptFailure } from "../../routine/script-failure.js";
import { routineSessionDestination } from "../../routine/jobs.js";
import { SupersededInterrupt } from "../../gateway/gateway-notices.js";
import { NOTIFICATION_MESSAGE_NAME, notificationCaseText, notificationTurnId, notificationVersionTag, parseNotificationTurnId, isShutdownError, saveNotificationResult } from "./notification-turns.js";
import { getSession, recordTurn } from "../../session/index.js";
import { createTurnCheckpointStore, type TurnCheckpoint } from "../../session/turn-checkpoints.js";

export interface RoutineNotificationDeps {
  dataDir: string;
  workdirRoot?: string;
  policy: Policy;
  mcpCatalog: () => McpCatalogEntry[];
  coreTools: () => Record<string, Tool>;
  channels: Channel[];
  gateway?: Gateway;
  systemChannel: string;
  runnerDeps: RoutineRunnerDeps;
  collectors: RoutineRegistry;
  stopSignal: AbortSignal;
}

export interface RoutineNotificationRuntime {
  sync: (records: RoutineJobRecord[]) => void;
  reconcile: (records: RoutineJobRecord[]) => Promise<void>;
  handleResumedTurn: (
    checkpoint: TurnCheckpoint,
    result: { ok: boolean; error?: unknown },
  ) => Promise<void>;
}

export function createNotificationRuntime(deps: RoutineNotificationDeps): RoutineNotificationRuntime {
  const { dataDir, workdirRoot, policy, mcpCatalog, coreTools, channels, gateway, systemChannel, runnerDeps, collectors, stopSignal } = deps;
  const notificationRuns = new Map<string, Promise<void>>();
  const track = (key: string, run: Promise<void>): void => {
    notificationRuns.set(key, run);
    const done = () => { if (notificationRuns.get(key) === run) notificationRuns.delete(key); };
    void collectors.track(run).then(done, done);
  };
  const sessionNoticeStaleReason = async (
    job: NotificationRoutine,
    expectedVersion: string,
    item: NotificationCase,
  ): Promise<string | undefined> => {
    const currentJob = (await loadRoutineJobs(dataDir)).find((record) => record.name === job.name);
    if (currentJob === undefined || currentJob.name === undefined || currentJob.notifications === undefined) {
      return "the notification routine is not active";
    }
    if (currentJob.paused === true) return "the notification routine is paused";
    if (routineJobVersion(currentJob) !== expectedVersion) return "the notification routine changed";
    if ((currentJob.notifications.target ?? "isolated") !== "session") return "the notification route changed";
    const bound = currentJob.sessionId?.trim();
    if (bound === undefined || bound === "" || bound !== job.sessionId) return "the notification routine has no bound chat";
    if (getSession(dataDir, bound) === undefined) return "the bound chat does not exist";
    const current = await getNotificationCase(dataDir, job, item.id);
    if (current === undefined || current.revision !== item.revision) return "the notification case changed or is gone";
    return undefined;
  };
  /** A turn the person cut short goes back to the queue; one that failed closes with its case in the chat. */
  const settleFailedTurn = async (job: NotificationRoutine, sessionId: string, marker: { id: string; revision: number }, error: unknown): Promise<void> => {
    const message = error instanceof Error ? error.message : String(error ?? "the notification turn failed");
    if (error instanceof SupersededInterrupt) {
      await releaseNotificationDispatch(dataDir, job, marker.id, marker.revision, message);
      return;
    }
    const at = new Date().toISOString();
    const detail = `${job.name} failed: ${message}`;
    const item = await getNotificationCase(dataDir, job, marker.id);
    await recordTurn(dataDir, sessionId, [{
      role: "user",
      name: "routine",
      content: `[routine:${job.name} @ ${at}] Failed: ${[detail, ...(item === undefined ? [] : [notificationCaseText(job, item, true)])].join("\n\n")}`,
    }]);
    saveNotificationResult(dataDir, job, marker, "failed");
    await appendExecution(dataDir, { sessionId, job: job.name, startedAt: at, endedAt: at, ok: false, error: detail, failureKind: "runtime" });
    log.warn(`[routine:${job.name}] notification notice failed: ${message}`);
  };
  const deliverSessionNotice = async (job: NotificationRoutine, bound: string, item: NotificationCase): Promise<void> => {
    if (gateway === undefined) return;
    const expectedVersion = routineJobVersion(job);
    let admitted = false;
    let staleReason: string | undefined;
    try {
      await gateway.schedule({
        id: notificationTurnId(job, item),
        user: "system",
        channel: systemChannel,
        sessionId: bound,
        name: NOTIFICATION_MESSAGE_NAME,
        text: notificationCaseText(job, item, true),
      }, undefined, async () => {
        staleReason = stopSignal.aborted
          ? "the notification runtime stopped"
          : await sessionNoticeStaleReason(job, expectedVersion, item);
        if (staleReason !== undefined) return false;
        admitted = true;
        return true;
      });
      if (admitted) {
        saveNotificationResult(dataDir, job, item, "success");
        return;
      }
      if (!stopSignal.aborted) {
        await releaseNotificationDispatch(dataDir, job, item.id, item.revision, staleReason).catch(() => undefined);
      }
    } catch (error) {
      if (stopSignal.aborted || isShutdownError(error)) return;
      await settleFailedTurn(job, bound, item, error);
    }
  };
  const runNotification = async (job: NotificationRoutine, item: NotificationCase): Promise<boolean> => {
    const configured = (await loadRoutineJobs(dataDir)).find((record) => record.name === job.name);
    if (configured === undefined || configured.updatedAt !== job.updatedAt || configured.paused || configured.notifications === undefined) return false;
    if ((configured.notifications.target ?? "isolated") === "session") {
      if (routineJobVersion(configured) !== routineJobVersion(job)) return false;
      if (gateway === undefined) {
        log.warn(`[routine:${job.name}] notification notice has no gateway`);
        return false;
      }
      const bound = configured.sessionId?.trim();
      if (bound === undefined || bound === "" || getSession(dataDir, bound) === undefined) return false;
      const current = await getNotificationCase(dataDir, job, item.id);
      if (current?.revision !== item.revision) return false;
      const key = `chat:${bound}`;
      const previous = notificationRuns.get(key) ?? Promise.resolve();
      const run = previous.catch(() => undefined).then(() => deliverSessionNotice(job, bound, item));
      track(key, run);
      return true;
    }
    const current = await getNotificationCase(dataDir, job, item.id);
    if (current?.revision !== item.revision) return false;
    const caseText = notificationCaseText(job, item);
    const key = `case:${item.id}`;
    const previous = notificationRuns.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      const startedAt = new Date().toISOString();
      const outcome = await runRoutineTick(configured, runnerDeps, {
        notificationCase: caseText,
        notification: { id: item.id, revision: item.revision },
      });
      await appendExecution(dataDir, {
        sessionId: configured.sessionId,
        job: job.name, startedAt, endedAt: new Date().toISOString(), ok: outcome.ok,
        ...(outcome.ok
          ? { result: tickResult(outcome), ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}) }
          : {
              error: outcome.message,
              ...(outcome.skipReason !== undefined ? { skipReason: outcome.skipReason } : {}),
              ...(outcome.skipReason === undefined && outcome.failureKind !== undefined ? { failureKind: outcome.failureKind } : {}),
              ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
            }),
      }).catch(err => log.error(`[routine] failed to record notification run of ${job.name}`, err));
      // The run already spent its attempts: the failure stays in the chat with its case.
      if (!outcome.ok) {
        log.warn(`[routine:${job.name}] notification run failed: ${outcome.message}`);
      }
    }).catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      await releaseNotificationDispatch(dataDir, job, item.id, item.revision, message).catch(() => undefined);
      log.warn(`[routine:${job.name}] notification run failed: ${message}`);
    });
    track(key, run);
    return true;
  };
  let notificationJobs = new Map<string, NotificationRoutine>();
  const collectNotifications = createNotificationCollector({
    dataDir,
    ...(workdirRoot !== undefined ? { workdirRoot } : {}),
    policy,
    dispatch: runNotification,
    approverFor: (sessionId, signal) => channelPreApprover(channels, sessionId, signal),
    runCodemode: async ({ code, signal }) => {
      const result = await runCodemodeValue(
        { dataDir, policy },
        { catalog: mcpCatalog, coreTools },
        code,
        signal,
      );
      if (!result.ok) throw new Error(result.error ?? "The notification collector failed.");
      return result.value;
    },
    isActive: (job) => notificationJobs.get(job.name)?.updatedAt === job.updatedAt,
  });
  const reportBrokenCollector = async (job: NotificationRoutine, error: unknown): Promise<void> => {
    const at = new Date().toISOString();
    const detail = `${job.name} failed: (collector) ${error instanceof Error ? error.message : String(error)}`;
    log.warn(`[routine:${job.name}] ${detail}`);
    const sessionId = routineSessionDestination(dataDir, job.sessionId);
    const opened = await reportScriptFailure({
      dataDir, job, sessionId, wake: runnerDeps.wakeAgent,
      record: () => recordTurn(dataDir, sessionId, [{ role: "user", name: "routine", content: `[routine:${job.name} @ ${at}] Failed: ${detail}` }]).then(() => true, () => false),
    });
    if (opened) await appendExecution(dataDir, { sessionId, job: job.name, startedAt: at, endedAt: at, ok: false, error: detail, failureKind: "runtime" });
  };
  const sync = (records: RoutineJobRecord[]): void => {
    notificationJobs = new Map(records.filter((job): job is NotificationRoutine =>
      job.name !== undefined && !job.paused && job.notifications !== undefined)
      .map((job) => [job.name, job]));
    for (const { name } of collectors.listStatus()) {
      if (!notificationJobs.has(name)) collectors.unregister(name);
    }
    for (const job of notificationJobs.values()) {
      collectors.upsert(job.name, { kind: "interval", ms: job.notifications.intervalMs }, async (signal) => {
        const runSignal = AbortSignal.any([signal, stopSignal]);
        try {
          await collectNotifications(job, runSignal);
          closeScriptFailure(dataDir, job.name);
        } catch (error) {
          if (!runSignal.aborted && notificationJobs.get(job.name)?.updatedAt === job.updatedAt) await reportBrokenCollector(job, error);
          throw error;
        }
      });
    }
    if (notificationJobs.size > 0) collectors.start();
    else collectors.stop();
  };
  const inboxJob = (record: RoutineJobRecord | undefined): NotificationInboxJob | undefined => {
    if (record === undefined || record.name === undefined || record.notifications === undefined) return undefined;
    return {
      name: record.name,
      createdAt: record.createdAt,
      notifications: record.notifications,
    };
  };
  const reconcile = async (records: RoutineJobRecord[]): Promise<void> => {
    const byName = new Map<string, RoutineJobRecord>();
    for (const record of records) if (record.name !== undefined) byName.set(record.name, record);
    const handled = new Set<string>();
    for (const session of listActiveRoutineSessions(dataDir)) {
      const marker = session.notification;
      if (marker === undefined) continue;
      const configured = byName.get(session.job);
      const definition = session.definition;
      const releaseWith = inboxJob(definition) ?? inboxJob(configured);
      const close = (): void => { saveRoutineSession(dataDir, { ...session, phase: "complete" }); };
      const abandon = async (reason: string): Promise<void> => {
        if (releaseWith !== undefined) {
          await releaseNotificationDispatch(dataDir, releaseWith, marker.id, marker.revision, reason).catch(() => undefined);
        }
        close();
      };
      const job = configured !== undefined && configured.notifications !== undefined && configured.paused !== true
        ? configured as NotificationRoutine
        : undefined;
      if (job === undefined) {
        await abandon("the notification routine is not active");
        continue;
      }
      if (definition !== undefined && (definition.createdAt !== job.createdAt || definition.updatedAt !== job.updatedAt)) {
        await abandon("the notification routine changed before the run finished");
        continue;
      }
      const current = await getNotificationCase(dataDir, job, marker.id);
      if (current === undefined || current.revision !== marker.revision) {
        await abandon("the notification case changed or is gone");
        continue;
      }
      const key = `${current.id}@${current.revision}`;
      handled.add(key);
      await markNotificationDispatched(dataDir, job, current.id, current.revision).catch(() => false);
      const admitted = await runNotification(job, current).catch(() => false);
      if (!admitted) {
        handled.delete(key);
        await abandon("the notification case could not be resumed");
      }
    }
    const checkpointStore = createTurnCheckpointStore(dataDir);
    const checkpoints = checkpointStore.list("chat").filter((checkpoint) => checkpoint.name === NOTIFICATION_MESSAGE_NAME);
    const handledCheckpoints = new Set<string>();
    for (const checkpoint of checkpoints) {
      const parsed = parseNotificationTurnId(checkpoint.id);
      if (parsed === undefined) continue;
      for (const record of records) {
        if (record.name === undefined || record.paused === true || record.notifications === undefined) continue;
        if ((record.notifications.target ?? "isolated") !== "session") continue;
        const bound = record.sessionId?.trim();
        if (bound === undefined || bound === "" || bound !== checkpoint.sessionId) continue;
        if (notificationVersionTag(record) !== parsed.version) continue;
        if (getSession(dataDir, bound) === undefined) continue;
        const job = record as NotificationRoutine;
        const current = await getNotificationCase(dataDir, job, parsed.caseId).catch(() => undefined);
        if (current === undefined || current.revision !== parsed.revision) continue;
        handled.add(`${current.id}@${current.revision}`);
        await markNotificationDispatched(dataDir, job, current.id, current.revision).catch(() => false);
        handledCheckpoints.add(`${checkpoint.sessionId}\0${checkpoint.turnId}`);
        break;
      }
    }
    for (const checkpoint of checkpoints) {
      if (!handledCheckpoints.has(`${checkpoint.sessionId}\0${checkpoint.turnId}`)) {
        checkpointStore.clear(checkpoint.sessionId, checkpoint.turnId);
      }
    }
    for (const record of records) {
      const job = inboxJob(record);
      if (job === undefined) continue;
      for (const item of await listDispatchedNotificationCases(dataDir, job).catch(() => [])) {
        const key = `${item.id}@${item.revision}`;
        if (handled.has(key)) continue;
        const last = notificationSession(dataDir, job.name, item);
        if (last?.phase === "complete") continue;
        await releaseNotificationDispatch(dataDir, job, item.id, item.revision, "the notification turn was interrupted").catch(() => undefined);
      }
    }
  };
  const handleResumedTurn = async (
    checkpoint: TurnCheckpoint,
    result: { ok: boolean; error?: unknown },
  ): Promise<void> => {
    if (checkpoint.name !== NOTIFICATION_MESSAGE_NAME || checkpoint.sessionId === undefined) return;
    const parsed = parseNotificationTurnId(checkpoint.id);
    if (parsed === undefined) return;
    const records = await loadRoutineJobs(dataDir).catch(() => []);
    const job = records.find((record) => {
      if (record.name === undefined || record.paused === true || record.notifications === undefined) return false;
      if ((record.notifications.target ?? "isolated") !== "session") return false;
      if (record.sessionId?.trim() !== checkpoint.sessionId) return false;
      return notificationVersionTag(record) === parsed.version;
    }) as NotificationRoutine | undefined;
    if (job === undefined) return;
    if (result.ok) {
      saveNotificationResult(dataDir, job, { id: parsed.caseId, revision: parsed.revision }, "success");
      return;
    }
    if (stopSignal.aborted || isShutdownError(result.error)) return;
    await settleFailedTurn(job, checkpoint.sessionId, { id: parsed.caseId, revision: parsed.revision }, result.error);
  };
  return { sync, reconcile, handleResumedTurn };
}
