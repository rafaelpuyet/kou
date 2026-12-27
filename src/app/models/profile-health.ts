import { setTimeout as delay } from "node:timers/promises";
import { classifyTurnError, markProfileFailure, type TurnErrorCode } from "../../gateway/turn-error.js";
import { log } from "../../logger.js";
import { defaultSessionId, getSession } from "../../session/index.js";
import { withDb } from "../../session/store.js";
import { saveRoutineSession, type RoutineSession } from "../../routine/sessions.js";

const HOUR = 3_600_000;
const RETRY_DELAY = 300_000;

interface Outage {
  profile: string;
  notice: string | null;
  probe_at: number;
}

export function isProviderFailure(error: unknown): boolean {
  return classifyTurnError(error).code !== "unknown" ||
    (error instanceof Error && ("statusCode" in error || /^AI_(APICall|Retry|LoadAPIKey)Error$/.test(error.name)));
}

export class ProfileHealth {
  private readonly active = new Map<string, number>();
  private readonly probing = new Map<string, boolean>();
  private readonly revisions = new Map<string, number>();
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private readonly sending = new Set<string>();
  notify?: (profile: string, session: string, reason?: TurnErrorCode) => Promise<boolean>;
  recovered?: (profile: string) => void;
  routineError?: (session: string, job: string, attempt: number, profile: string, reason: TurnErrorCode) => void;

  constructor(
    private readonly dataDir: string,
    private readonly probe: (profile: string, signal: AbortSignal) => Promise<boolean>,
    private readonly now = Date.now,
    private readonly sleep = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
  ) {}

  isDown(profile: string): boolean {
    return withDb(this.dataDir, db => !!db.prepare("SELECT 1 FROM model_outages WHERE profile=?").get(profile));
  }

  forget(profile: string): boolean {
    return withDb(this.dataDir, db => db.prepare("DELETE FROM model_outages WHERE profile=?").run(profile).changes === 1);
  }

  private restore(profile: string): void {
    if (this.forget(profile)) this.recovered?.(profile);
  }

  /** The profile points at other models: what the previous ones did no longer describes it. */
  reconfigured(profile: string): void {
    this.revisions.set(profile, (this.revisions.get(profile) ?? 0) + 1);
    if (this.probing.has(profile)) this.probing.set(profile, false);
    this.restore(profile);
  }

  private async flush(profile: string, session: string, reason?: TurnErrorCode): Promise<void> {
    if (!this.notify || this.sending.has(profile)) return;
    this.sending.add(profile);
    try {
      const chat = getSession(this.dataDir, session) === undefined ? defaultSessionId(this.dataDir) : session;
      if (await this.notify(profile, chat, reason)) {
        withDb(this.dataDir, db => db.prepare("UPDATE model_outages SET notice=NULL WHERE profile=? AND notice=?").run(profile, session));
      }
    } catch (error) {
      log.warn("[models] outage notification pending", error);
    } finally {
      this.sending.delete(profile);
    }
  }

  async run<T>(profile: string, execute: () => Promise<T>, session = "", signal?: AbortSignal): Promise<T> {
    this.active.set(profile, (this.active.get(profile) ?? 0) + 1);
    const revision = this.revisions.get(profile);
    try {
      const result = await execute();
      this.restore(profile);
      return result;
    } catch (error) {
      if (!signal?.aborted && isProviderFailure(error)) {
        // A newer real failure takes precedence over a slow probe.
        if (this.probing.has(profile)) this.probing.set(profile, false);
        markProfileFailure(error);
        if (revision !== this.revisions.get(profile)) throw error;
        const row = withDb(this.dataDir, db => db.prepare(`
          INSERT INTO model_outages(profile,probe_at,notice) VALUES(?,?,?)
          ON CONFLICT(profile) DO UPDATE SET probe_at=excluded.probe_at RETURNING notice
        `).get(profile, this.now() + HOUR, session)) as { notice: string | null };
        if (row.notice !== null) await this.flush(profile, row.notice, classifyTurnError(error).code);
      }
      throw error;
    } finally {
      const left = (this.active.get(profile) ?? 1) - 1;
      if (left === 0) this.active.delete(profile);
      else this.active.set(profile, left);
    }
  }

  async tick(): Promise<void> {
    const pending = withDb(this.dataDir, db => db.prepare(
      "SELECT * FROM model_outages WHERE notice IS NOT NULL OR probe_at<=?"
    ).all(this.now())) as unknown as Outage[];
    await Promise.all(pending.map(async ({ profile, notice, probe_at }) => {
      if (notice !== null) await this.flush(profile, notice);
      if (probe_at > this.now() || this.active.has(profile) || this.probing.has(profile)) return;
      const claimed = withDb(this.dataDir, db => db.prepare(
        "UPDATE model_outages SET probe_at=? WHERE profile=? AND probe_at=?"
      ).run(this.now() + HOUR, profile, probe_at));
      if (!claimed.changes) return;
      this.probing.set(profile, true);
      try {
        const ok = await this.probe(profile, this.shutdown.signal).catch(() => false);
        if (ok && this.probing.get(profile) && !this.shutdown.signal.aborted) this.restore(profile);
      } finally {
        this.probing.delete(profile);
      }
    }));
  }

  start(): void {
    const check = () => void this.tick().catch(err => log.warn("[models] health check failed", err));
    check();
    this.timer = setInterval(check, 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.shutdown.abort();
  }

  private async due(session: RoutineSession, stop: AbortSignal): Promise<void> {
    const wait = (session.retryAt ?? 0) - this.now();
    if (wait > 0) await this.sleep(wait, stop);
    stop.throwIfAborted();
  }

  /** Sends a saved result with the same two persisted retries as the model, without calling it. */
  async delivery(session: RoutineSession, send: () => Promise<boolean>): Promise<boolean> {
    for (;;) {
      await this.due(session, this.shutdown.signal);
      const sent = await send();
      const failures = sent ? 3 : (session.deliveryFailures ?? 0) + 1;
      if (failures >= 3) {
        delete session.deliveryFailures;
        delete session.retryAt;
      } else {
        session.deliveryFailures = failures;
        session.retryAt = this.now() + RETRY_DELAY;
        log.warn(`[routine] ${session.job} delivery failed on attempt ${failures}; retrying in five minutes`);
      }
      saveRoutineSession(this.dataDir, session);
      if (failures >= 3) return sent;
    }
  }

  async routine<T>(
    profile: () => string, session: RoutineSession, destination: string, execute: () => Promise<T>, signal?: AbortSignal,
  ): Promise<T> {
    const stop = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    for (;;) {
      await this.due(session, stop);
      const used = profile();
      try {
        const result = await this.run(used, execute, destination, stop);
        delete session.retryAt;
        return result;
      } catch (error) {
        if (stop.aborted || !isProviderFailure(error)) throw error;
        const failures = session.modelFailures = (session.modelFailures ?? 0) + 1;
        if (failures < 3) session.retryAt = this.now() + RETRY_DELAY;
        else {
          delete session.retryAt;
          session.phase = "complete";
        }
        saveRoutineSession(this.dataDir, session);
        this.routineError?.(destination, session.job, failures, used, classifyTurnError(error).code);
        if (failures >= 3) throw error;
      }
    }
  }
}
