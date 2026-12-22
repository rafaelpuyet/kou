import { abortWorkers, drainWorkers } from "../subagents/delegate-state.js";
import { log } from "../logger.js";
import { createSubagentDelivery, resumeSubagentNotices } from "../subagents/delivery.js";
import { resumeSubagentRuns } from "../subagents/delegate-task.js";
import { sweepExpiredSessions } from "../subagents/sessions.js";
import {
  listPendingSubagentResults,
  listSessions,
  recordPendingSubagentResult,
  removePendingSubagentResult,
} from "../session/index.js";
import type { PendingSubagentResult } from "../session/index.js";
import type { Gateway, Incoming } from "../gateway/index.js";
import type { AppBase } from "./app-bootstrap.js";
import type { SubagentWiring } from "./app-goal-review.js";

interface SubagentStartupDeps {
  base: AppBase;
  wiring: SubagentWiring;
  gateway: Gateway;
  systemChannel: string;
}

export async function startSubagentRuntime({
  base,
  wiring,
  gateway,
  systemChannel,
}: SubagentStartupDeps) {
  const { dataDir, config } = base;
  const subagentRetries = new AbortController();
  const subagentNoticeDelivery = {
    schedule: (msg: Incoming) => gateway.schedule(msg),
    target: () => ({ channel: systemChannel, user: "me" }),
    release: (notice: PendingSubagentResult, sessionId: string) =>
      removePendingSubagentResult(dataDir, sessionId, notice),
    retry: { signal: subagentRetries.signal },
  };
  wiring.subagentDeliverRef.fn = createSubagentDelivery({
    ...subagentNoticeDelivery,
    persist: (message, notice, sessionId) =>
      recordPendingSubagentResult(dataDir, sessionId, notice, message),
  });

  // Close inactive workers while preserving their evidence and pending runs.
  try {
    const ttlMs = (config.subagents.ttlHours ?? 8) * 3600_000;
    const expired = sweepExpiredSessions(dataDir, ttlMs);
    if (expired.length > 0) log.info(`[subagent] swept ${expired.length} expired session(s)`);
  } catch (err) {
    log.error(`[subagent] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Snapshot before accepting messages, so a new result is queued only by its live delivery.
  const pendingSubagentNotices = await Promise.all(
    listSessions(dataDir).map(async (session) =>
      (await listPendingSubagentResults(dataDir, session.id)).map((notice) => ({
        sessionId: session.id,
        notice,
      })),
    ),
  )
    .then((groups) => groups.flat())
    .catch((err: unknown) => {
      log.error(
        `[subagent] could not load pending notices: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    });

  void resumeSubagentNotices(pendingSubagentNotices, subagentNoticeDelivery).catch((err: unknown) =>
    log.error(
      `[subagent] pending notice not resumed: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );

  return {
    abort: () => { subagentRetries.abort(); abortWorkers(); },
    drain: drainWorkers,
    resumeInFlight: () => {
      // Subagent runs a previous process left in flight continue too (routine-owned ones resume
      // from setupRoutine with their own toolset).
      const resumedSubagents = resumeSubagentRuns(
        dataDir,
        { ...wiring.delegateDeps, dataDir },
        (run) => !run.routineOwned,
      );
      if (resumedSubagents > 0) log.info(`[subagent] resumed ${resumedSubagents} run(s) in flight`);
    },
  };
}

export type SubagentStartup = Awaited<ReturnType<typeof startSubagentRuntime>>;
