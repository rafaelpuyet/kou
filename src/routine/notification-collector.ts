import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { log } from "../logger.js";
import { runExecFile } from "../tools/context/context.js";
import type { PreApprover } from "../tools/context/context.js";
import { policyGate } from "../tools/gate.js";
import { assertWithinRoots } from "../tools/paths.js";
import type { Policy } from "../tools/policy.js";
import { withRunScope } from "../tools/run-scope.js";
import {
  getNotificationCursor,
  ingestNotificationBatch,
  listNotificationCases,
  markNotificationDispatched,
  parseNotificationBatch,
  releaseNotificationDispatch,
  type NotificationCase,
} from "./notification-inbox.js";
import { scriptFailureText } from "./script-runner.js";
import type { RoutineNotifications } from "./notifications-config.js";
import type { RoutineJobRecord } from "./store.js";

export type NotificationRoutine = RoutineJobRecord & { name: string; notifications: RoutineNotifications };

/** At most three turns per tick; the rest keeps its place for the next one. */
const DISPATCH_BATCH_SIZE = 3;

export interface CollectorDeps {
  dataDir: string;
  /** Collector cwd override for tests; default dataDir. */
  workdirRoot?: string;
  policy: Policy;
  dispatch?: (job: NotificationRoutine, item: NotificationCase) => Promise<boolean>;
  runCodemode?: (input: { code: string; signal: AbortSignal }) => Promise<unknown>;
  approverFor?: (sessionId: string, signal?: AbortSignal) => PreApprover | undefined;
  isActive: (job: NotificationRoutine) => boolean;
}

async function poll(job: NotificationRoutine, deps: CollectorDeps, signal: AbortSignal): Promise<void> {
  const cwd = resolve(deps.workdirRoot ?? deps.dataDir);
  const relativePath = job.notifications.scriptPath;
  const cursor = await getNotificationCursor(deps.dataDir, job);
  if (job.notifications.runtime === "codemode") {
    if (deps.runCodemode === undefined) throw new Error("The codemode collector runtime is not available.");
    const file = assertWithinRoots(join(cwd, relativePath), [cwd], "readable");
    const source = await readFile(file, "utf-8");
    const code = `const cursor = ${JSON.stringify(cursor ?? "")};\n${source}`;
    const result = await policyGate(deps.policy, "codemode", { action: "run" }, () => {
      signal.throwIfAborted();
      const approver = job.sessionId !== undefined ? deps.approverFor?.(job.sessionId, signal) : undefined;
      return withRunScope({
        sendRef: { used: false, silent: false },
        sessionId: `collector:${job.name}`,
        ...(job.sessionId !== undefined ? { chatSessionId: job.sessionId } : {}),
        ...(approver !== undefined ? { approver } : {}),
      }, () => deps.runCodemode!({ code, signal }));
    });
    signal.throwIfAborted();
    if (deps.isActive(job)) {
      await ingestNotificationBatch(deps.dataDir, job, parseNotificationBatch(JSON.stringify(result === undefined ? null : result)));
    }
    return;
  }
  // The policy checks precisely the file the subprocess receives; the path is never run through a shell.
  const command = `node "./${relativePath}"`;
  const output = await policyGate(deps.policy, "bash", { command, cwd }, async () => {
    signal.throwIfAborted();
    const file = assertWithinRoots(join(cwd, relativePath), [cwd], "readable");
    try {
      return await runExecFile(process.execPath, [file], {
        cwd, signal, timeoutMs: 30_000, maxBuffer: 2 * 1024 * 1024,
        extraEnv: { KOU_NOTIFICATION_CURSOR: cursor ?? "" },
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`The notification collector did not complete: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (output.exitCode !== 0) throw new Error(`The notification collector failed. ${scriptFailureText(output)}`);
  signal.throwIfAborted();
  if (deps.isActive(job)) await ingestNotificationBatch(deps.dataDir, job, parseNotificationBatch(output.stdout));
}

export function createNotificationCollector(deps: CollectorDeps): (job: NotificationRoutine, signal: AbortSignal) => Promise<void> {
  const inFlight = new Set<string>();
  const dispatchReady = async (job: NotificationRoutine, signal: AbortSignal): Promise<void> => {
    const wake = deps.dispatch;
    if (wake === undefined || signal.aborted || !deps.isActive(job)) return;
    for (const item of await listNotificationCases(deps.dataDir, job, DISPATCH_BATCH_SIZE)) {
      if (inFlight.has(item.id) || signal.aborted || !deps.isActive(job)) continue;
      inFlight.add(item.id);
      try {
        // Claim the revision before waking anyone: two ticks can never start the same turn.
        if (!await markNotificationDispatched(deps.dataDir, job, item.id, item.revision)) continue;
        const admitted = await wake(job, item);
        if (!admitted) await releaseNotificationDispatch(deps.dataDir, job, item.id, item.revision);
      } catch {
        await releaseNotificationDispatch(deps.dataDir, job, item.id, item.revision);
        if (!signal.aborted) log.warn(`[routine:${job.name}] notification turn left pending`);
      } finally {
        inFlight.delete(item.id);
      }
    }
  };
  return async (job, signal) => {
    signal.throwIfAborted();
    await dispatchReady(job, signal);
    try {
      await poll(job, deps, signal);
    } finally {
      // Ingested cases must be dispatched even when the source failed this poll.
      await dispatchReady(job, signal);
    }
  };
}
