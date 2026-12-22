import { log } from "../logger.js";
import { JOURNAL_CLOSE_NAME } from "./defaults.js";
import { withDb } from "../storage/database.js";
import { acquireTickLock } from "./lock.js";
import { appendExecution, readExecutions, type RoutineFailureKind, type RoutineResult } from "./executions.js";
import { resolveCatchUp } from "./registry-catchup.js";
import { completeOneShot } from "./one-shot.js";
import { manualRoutineRunning } from "./sessions.js";
import {
  computeNextRunAt,
  computePreviousRunAt,
  isOneShot,
  nextRunAt,
  parseSince,
  type Schedule,
} from "./registry-schedule.js";

type JobResult = void | { skipReason: string } | { failed: RoutineFailureKind; error: string; summary?: string; exhausted?: boolean; occurrence?: Date } | { result: RoutineResult; summary?: string; occurrence?: Date };
export type JobFn = (signal: AbortSignal, scheduledAt?: Date) => Promise<JobResult> | JobResult;

export interface JobStatus {
  name: string;
  running: boolean;
  runs: number;
  lastRun?: string;
  lastOk?: boolean;
  lastError?: string;
  nextRunAt?: string;
}

interface RunOutcome {
  name: string;
  skipped: boolean;
  ok?: boolean;
  failureKind?: RoutineFailureKind;
  error?: string;
  skipReason?: string;
}

export interface Entry {
  name: string;
  schedule: Schedule;
  fn: JobFn;
  version?: string;
  sessionId?: string;
  finishedAt?: number;
  running: boolean;
  runs: number;
  lastRun?: string;
  lastOk?: boolean;
  lastError?: string;
  nextRunAt?: Date;
  /** The named predecessor must succeed on this local day. */
  after?: string;
  /** Definition timestamp; occurrences before it are never caught up. */
  since?: number;
  /** The first tick after start compares the last occurrence with the run history. */
  catchUpPending: boolean;
}

const DEFAULT_TICK_MS = 60_000;

interface RoutineRegistryOptions {
  /** Data dir for the tick lock and execution history. Omit to disable both. */
  dataDir?: string;
  journalReady?: (scheduled: Date, now: Date) => boolean;
  collectorDir?: string;
  tickMs?: number;
  lockStaleMs?: number;
  afterRun?: (name: string) => void;
  onStop?: () => void;
}

/** The instance lock protects the data directory. The tick lock only covers planning. */
export class RoutineRegistry {
  private readonly pending = new Set<Promise<unknown>>();
  private stopped = false;
  private readonly entries = new Map<string, Entry>();
  private readonly dataDir?: string;
  private readonly journalReady?: RoutineRegistryOptions["journalReady"];
  private readonly collectorDir?: string;
  private readonly tickMs: number;
  private readonly lockStaleMs: number;
  private readonly afterRun?: (name: string) => void;
  private readonly onStop?: () => void;
  private started = false;
  private timer?: NodeJS.Timeout;

  constructor(opts: RoutineRegistryOptions = {}) {
    this.dataDir = opts.dataDir;
    this.collectorDir = opts.collectorDir;
    this.journalReady = opts.journalReady;
    this.afterRun = opts.afterRun;
    this.onStop = opts.onStop;
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
    this.lockStaleMs = opts.lockStaleMs ?? Math.max(this.tickMs * 3, 15 * 60_000);
  }

  register(name: string, schedule: Schedule, fn: JobFn, opts?: { after?: string; since?: string; sessionId?: string }): void {
    if (this.entries.has(name)) throw new Error(`duplicate job: ${name}`);
    if (name.trim() === "") throw new Error("job without name");
    const entry: Entry = {
      name,
      schedule,
      fn,
      running: false,
      runs: 0,
      catchUpPending: false,
      ...(opts?.after ? { after: opts.after } : {}),
      ...(parseSince(opts?.since) !== undefined ? { since: parseSince(opts?.since) } : {}),
      ...(opts?.sessionId?.trim() ? { sessionId: opts.sessionId.trim() } : {}),
    };
    if (this.started) entry.nextRunAt = nextRunAt(schedule);
    this.entries.set(name, entry);
  }

  /** Adds the job or adopts the new definition; a changed schedule recomputes the next run. */
  upsert(name: string, schedule: Schedule, fn: JobFn, opts?: { after?: string; version?: string; since?: string; sessionId?: string }): void {
    if (name.trim() === "") throw new Error("job without name");
    const existing = this.entries.get(name);
    const since = parseSince(opts?.since);
    if (existing === undefined) {
      this.entries.set(name, {
        name,
        schedule,
        fn,
        version: opts?.version,
        running: false,
        runs: 0,
        catchUpPending: false,
        ...(opts?.after ? { after: opts.after } : {}),
        ...(opts?.sessionId?.trim() ? { sessionId: opts.sessionId.trim() } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(this.started ? { nextRunAt: this.next(name, schedule) } : {}),
      });
      return;
    }
    const sameSchedule = JSON.stringify(existing.schedule) === JSON.stringify(schedule);
    const replacement = opts?.version !== existing.version;
    existing.schedule = schedule;
    existing.fn = fn;
    existing.version = opts?.version;
    if (since !== undefined) existing.since = since;
    if (opts?.after !== undefined) existing.after = opts.after || undefined;
    if (opts?.sessionId !== undefined) {
      const sessionId = opts.sessionId.trim();
      if (sessionId === "") delete existing.sessionId;
      else existing.sessionId = sessionId;
    }
    if (this.started && (!sameSchedule || (replacement && isOneShot(schedule) && existing.nextRunAt === undefined))) {
      existing.nextRunAt = this.next(name, schedule);
    }
  }

  /** A run already in flight finishes; the job just stops being scheduled. */
  unregister(name: string): void {
    this.entries.delete(name);
    if (this.collectorDir) withDb(this.collectorDir, db => db.prepare("DELETE FROM collector_deadlines WHERE job=?").run(name));
  }

  private next(name: string, schedule: Schedule, now = new Date()): Date | undefined {
    if (!this.collectorDir || schedule.kind !== "interval") return computeNextRunAt(schedule, now);
    return withDb(this.collectorDir, db => {
      const row = db.prepare("SELECT due FROM collector_deadlines WHERE job=? AND interval_ms=?").get(name, schedule.ms);
      const due = row ? Number(row["due"]) : now.getTime() + schedule.ms;
      if (!row) db.prepare("INSERT OR REPLACE INTO collector_deadlines VALUES(?,?,?)").run(name,schedule.ms,due);
      return new Date(due);
    });
  }

  start(): void {
    if (this.started) return;
    const now = new Date();
    // Isolate each schedule: one bad one must not leave every other job without a plan.
    for (const entry of this.entries.values()) {
      entry.nextRunAt = this.next(entry.name,entry.schedule,now);
      entry.catchUpPending = true;
    }
    this.started = true;
    this.stopped = false;
    this.timer = setInterval(() => void this.tickOnce(), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.onStop?.();
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const done = () => this.pending.delete(work);
    void work.then(done, done);
    return work;
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }

  async runNow(name: string, opts?: { preserveOneShot?: boolean }): Promise<RunOutcome> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`unknown job: ${name}`);
    if (this.dataDir !== undefined && manualRoutineRunning(this.dataDir, name)) return { name, skipped: true };
    if (this.stopped || entry.running) return { name, skipped: true };
    // A manual or recovered run that starts while a scheduled occurrence is pending covers it,
    // so the next tick does not repeat the same slot.
    if (!isOneShot(entry.schedule) && entry.nextRunAt !== undefined && entry.nextRunAt.getTime() <= Date.now()) {
      entry.nextRunAt = computeNextRunAt(entry.schedule);
    }
    return this.track(this.execute(entry, opts?.preserveOneShot === true));
  }

  listStatus(): JobStatus[] {
    return [...this.entries.values()].map((e) => ({
      name: e.name,
      running: e.running,
      runs: e.runs,
      ...(e.lastRun !== undefined ? { lastRun: e.lastRun } : {}),
      ...(e.lastOk !== undefined ? { lastOk: e.lastOk } : {}),
      ...(e.lastError !== undefined ? { lastError: e.lastError } : {}),
      ...(e.nextRunAt !== undefined ? { nextRunAt: e.nextRunAt.toISOString() } : {}),
    }));
  }

  tickOnce(): Promise<void> {
    return this.track(this.tick());
  }

  private async tick(): Promise<void> {
    if (!this.started) return;
    const release = this.dataDir === undefined ? async () => undefined : await acquireTickLock(this.dataDir, this.lockStaleMs);
    if (release === null) return;
    const due: Array<{ entry: Entry; scheduledAt: Date }> = [];
    const now = new Date();
    try {
      for (const entry of this.entries.values()) await resolveCatchUp(this.dataDir, entry, now);
      if (!this.started) return;
      const journal = this.entries.get(JOURNAL_CLOSE_NAME);
      if (journal && this.journalReady && !journal.running) {
        const latest = computePreviousRunAt(journal.schedule, now);
        if (latest) {
          journal.nextRunAt = this.journalReady(latest, now) ? latest : computeNextRunAt(journal.schedule, now);
        }
      }
      for (const entry of this.entries.values()) {
        if (this.dataDir !== undefined && manualRoutineRunning(this.dataDir, entry.name)) continue;
        if (entry.running || entry.nextRunAt === undefined) continue;
        if (entry.nextRunAt.getTime() > now.getTime()) continue;
        const prerequisite = entry.after ? this.entries.get(entry.after) : undefined;
        if (prerequisite?.running) continue;
        let scheduledAt = computePreviousRunAt(entry.schedule, now) ?? entry.nextRunAt;
        if (entry.schedule.kind === "interval") {
          const ms = entry.schedule.ms;
          scheduledAt = new Date(now.getTime() - (now.getTime() - scheduledAt.getTime()) % ms);
          const next = scheduledAt.getTime() + ms;
          if (this.collectorDir) withDb(this.collectorDir, db => db.prepare("UPDATE collector_deadlines SET due=? WHERE job=?").run(next,entry.name));
          entry.nextRunAt = new Date(next);
        } else entry.nextRunAt = isOneShot(entry.schedule) ? undefined : nextRunAt(entry.schedule, now);
        due.push({ entry, scheduledAt });
      }
      // Reserve after selection so a prerequisite due in this batch can run first.
      for (const { entry } of due) entry.running = true;
    } finally {
      await release();
    }
    const running = new Map<string, Promise<RunOutcome>>();
    for (const { entry, scheduledAt } of due) {
      if (!entry.after) running.set(entry.name, this.runReserved(entry, scheduledAt));
    }
    await Promise.allSettled(due.map(async ({ entry, scheduledAt }) => {
      if (!entry.after) return running.get(entry.name);
      const current = running.get(entry.after);
      const ready = current ? (await current).ok : await this.succeededToday(entry.after, now);
      if (!ready) {
        entry.running = false;
        entry.nextRunAt = computePreviousRunAt(entry.schedule, new Date()) ?? scheduledAt;
        return;
      }
      return this.runReserved(entry, scheduledAt);
    }));
  }

  private async runReserved(entry: Entry, scheduledAt: Date, blocked?: string): Promise<RunOutcome> {
    if (!this.started || this.entries.get(entry.name) !== entry) {
      entry.running = false;
      return { name: entry.name, skipped: true };
    }
    // A manual session may have started while releasing the lock or waiting for a prerequisite.
    if (this.dataDir !== undefined && manualRoutineRunning(this.dataDir, entry.name)) {
      entry.running = false;
      entry.nextRunAt = scheduledAt;
      return { name: entry.name, skipped: true };
    }
    return this.execute(entry, false, blocked, scheduledAt);
  }

  private async succeededToday(name: string, now: Date): Promise<boolean> {
    const entry = this.entries.get(name);
    if (!entry || entry.running) return false;
    const due = computePreviousRunAt(entry.schedule, now);
    if (name === JOURNAL_CLOSE_NAME && this.journalReady && this.dataDir && due) {
      // Publication can finish just before a crash prevents the execution log from being written.
      const day = new Date(due);
      day.setHours(0, 0, 0, 0);
      const cursor = withDb(this.dataDir, db => db.prepare("SELECT next_day FROM journal_progress WHERE id=1").get());
      if (cursor) return Number(cursor["next_day"]) >= day.getTime();
    }
    if (entry.lastRun) return entry.lastOk === true && Date.parse(entry.lastRun) >= (due?.getTime() ?? 0);
    if (!this.dataDir) return false;
    const [last] = await readExecutions(this.dataDir, 1, name);
    return last?.ok === true && Date.parse(last.startedAt) >= (due?.getTime() ?? 0);
  }

  private async execute(entry: Entry, preserveOneShot = false, blocked?: string, scheduledAt?: Date): Promise<RunOutcome> {
    const { schedule, version, fn, sessionId } = entry;
    entry.running = true;
    entry.runs += 1;
    const startedAt = new Date().toISOString();
    entry.lastRun = startedAt;
    const controller = new AbortController();
    let ok = true;
    let exhausted = false;
    let error: string | undefined;
    let skipReason: string | undefined;
    let failureKind: RoutineFailureKind | undefined;
    let summary: string | undefined;
    let outcome: { result: RoutineResult } | undefined;
    try {
      const result = blocked ? { skipReason: blocked } : await fn(controller.signal, scheduledAt);
      delete entry.lastError;
      if (result && "skipReason" in result) {
        ok = false;
        skipReason = result.skipReason;
        delete entry.lastOk;
        return { name: entry.name, skipped: true, ok, skipReason };
      }
      scheduledAt ??= result?.occurrence;
      if (result && "failed" in result) {
        ok = false;
        exhausted = result.exhausted === true;
        failureKind = result.failed;
        error = result.error;
        summary = result.summary;
        entry.lastOk = false;
        entry.lastError = error;
        return { name: entry.name, skipped: false, ok, failureKind, error };
      }
      outcome = result ? { result: result.result } : undefined;
      summary = result?.summary;
      entry.lastOk = true;
      return { name: entry.name, skipped: false, ok: true };
    } catch (e: unknown) {
      ok = false;
      failureKind = "runtime";
      error = e instanceof Error ? e.message : String(e);
      entry.lastOk = false;
      entry.lastError = error;
      return { name: entry.name, skipped: false, ok: false, failureKind, error };
    } finally {
      try {
        if (this.dataDir !== undefined) {
          const execution = {
            job: entry.name,
            startedAt,
            endedAt: new Date().toISOString(),
            ok,
            ...outcome,
            ...(summary !== undefined ? { summary } : {}),
            ...(failureKind !== undefined ? { failureKind } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(scheduledAt !== undefined ? { scheduledAt: scheduledAt.toISOString() } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(skipReason !== undefined ? { skipReason } : {}),
            ...(entry.nextRunAt !== undefined ? { nextRunAt: entry.nextRunAt.toISOString() } : {}),
          };
          const record = version && isOneShot(schedule) && (ok || exhausted) && !preserveOneShot
            ? completeOneShot(this.dataDir, version, execution)
            : appendExecution(this.dataDir, execution);
          await record.catch(err => log.error(`[routine] failed to record ${entry.name}`, err));
        }
        this.afterRun?.(entry.name);
        if (isOneShot(schedule) && (ok || exhausted) && !preserveOneShot) {
          const current = this.entries.get(entry.name);
          if (current === entry && current.version === version && (version !== undefined || current.fn === fn)) {
            this.unregister(entry.name);
          }
        }
      } finally {
        entry.finishedAt = Date.now();
        entry.running = false;
      }
    }
  }
}

