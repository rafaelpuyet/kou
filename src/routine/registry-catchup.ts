import type { Entry } from "./registry-core.js";
import { readExecutions } from "./executions.js";
import { computePreviousRunAt, isOneShot } from "./registry-schedule.js";
import { manualRoutineRunning } from "./sessions.js";

/**
 * On the first tick after start, a recurring routine whose last scheduled occurrence fell
 * while the process was off (or suspended) becomes due once now, instead of waiting for the
 * next occurrence; missed occurrences never accumulate.
 */
export async function resolveCatchUp(dataDir: string | undefined, entry: Entry, now: Date): Promise<void> {
  if (!entry.catchUpPending) return;
  if (dataDir === undefined) {
    entry.catchUpPending = false;
    return;
  }
  // A run in flight already covers the pending occurrence; check again once it finishes.
  if (entry.running || manualRoutineRunning(dataDir, entry.name)) return;
  entry.catchUpPending = false;
  const schedule = entry.schedule;
  if (schedule.kind === "events" || isOneShot(schedule)) return;
  const history = (await readExecutions(dataDir, 5, entry.name).catch(() => []))
    // Late-skip records written by older versions are not runs.
    .filter((run) => run.skipReason?.startsWith("late by ") !== true);
  const last = history.at(-1);
  const lastStart = last === undefined ? undefined : Date.parse(last.startedAt);
  const lastEnd = last === undefined ? undefined : Date.parse(last.endedAt);
  const since = entry.since;
  if (schedule.kind === "interval") {
    if (lastStart === undefined || Number.isNaN(lastStart)) return;
    const due = last?.nextRunAt ? Date.parse(last.nextRunAt) : lastStart + schedule.ms;
    if (Number.isFinite(due) && (since === undefined || due >= since)) entry.nextRunAt = new Date(due);
    return;
  }
  const latest = computePreviousRunAt(schedule, now);
  if (latest === undefined) return;
  if (since !== undefined && latest.getTime() < since) return;
  const finished = last?.scheduledAt ? Date.parse(last.scheduledAt) : Number.isNaN(lastEnd) ? lastStart : lastEnd;
  if (finished !== undefined && !Number.isNaN(finished) && finished >= latest.getTime()) return;
  entry.nextRunAt = latest;
}
