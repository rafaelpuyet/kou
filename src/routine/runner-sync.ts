import { DREAMING_NAME, JOURNAL_CLOSE_NAME } from "./defaults.js";
import { routineJobVersion, type RoutineJobRecord } from "./store.js";
import type { RoutineRegistry } from "./registry.js";
import type { RoutineSyncDeps } from "./runner-types.js";
import { routineJobFn } from "./runner-core.js";

export function syncRoutineRegistry(
  registry: RoutineRegistry,
  records: readonly RoutineJobRecord[],
  deps: RoutineSyncDeps,
): void {
  const planned = new Set<string>();
  for (const job of records) {
    if (job.paused === true) continue;
    // One trigger per routine: a collector-driven job never enters the clock.
    if (job.notifications !== undefined) continue;
    const name = (job.name ?? "").trim();
    if (name === "") continue;
    const handler = job.internal === true ? deps.nativeRoutines?.[name] : undefined;
    // An internal routine whose code this build lacks has nothing to run, so it stays out.
    if (job.internal === true && handler === undefined) continue;
    registry.upsert(name, job.schedule, handler ?? routineJobFn(job, deps), {
      ...(name === DREAMING_NAME ? { after: JOURNAL_CLOSE_NAME } : {}),
      ...(job.schedule.kind === "once" ? { version: routineJobVersion(job) } : {}),
      since: job.updatedAt,
      sessionId: job.sessionId ?? "",
    });
    planned.add(name);
  }
  for (const { name } of registry.listStatus()) {
    if (!planned.has(name)) registry.unregister(name);
  }
}

