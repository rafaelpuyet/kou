// Turn-level liveness guard (last resort): the per-call stream watchdogs cut a stalled
// model call; this one covers a turn that reports no activity at all, so the single-turn
// slot is freed. It counts INACTIVITY, never total duration, so a healthy long turn is
// untouched, and it revalidates against the latest activity before aborting.
// Inactivity deadline: 600 s, polled every 15 s. The abort reason is
// a `TurnInactivityError`, which the gateway tells apart from a user interrupt.
import { log } from "../logger.js";
import { processEnv } from "../env.js";

export const DEFAULT_TURN_INACTIVITY_MS = 600_000;

/** Production poll cadence (15 s); a shorter budget gets a shorter poll. */
export const TURN_LIVENESS_POLL_MS = 15_000;

/** Abort reason when the guard cuts a stuck turn; `ms` lets the notice name the deadline. */
export class TurnInactivityError extends Error {
  constructor(readonly ms: number) {
    super(`turn had no activity for ${ms} ms`);
    this.name = "TurnInactivityError";
  }
}

export function isTurnInactivity(reason: unknown): boolean {
  return reason instanceof TurnInactivityError;
}

/** A user or shutdown interrupt needs no separate failure notice. */
export function isTurnInterrupted(signal: AbortSignal): boolean {
  return signal.aborted && !isTurnInactivity(signal.reason);
}

/** Millisecond counts are technical; the person who lost the turn needs the deadline. */
export function formatInactivityMs(ms: number): string {
  if (ms < 1_000) return "less than a second";
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/** KOU_TURN_INACTIVITY_MS wins over the default; zero or negative disables the guard. */
export function resolveTurnInactivityMs(overrides: NodeJS.ProcessEnv = processEnv()): number {
  const raw = (overrides["KOU_TURN_INACTIVITY_MS"] ?? "").trim();
  if (raw === "") return DEFAULT_TURN_INACTIVITY_MS;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : DEFAULT_TURN_INACTIVITY_MS;
}

/** The production cadence, or a quarter of a shorter budget so it is still enforced promptly. */
export function livenessPollMs(inactivityMs: number): number {
  return Math.max(1, Math.min(TURN_LIVENESS_POLL_MS, Math.floor(inactivityMs / 4)));
}

export interface TurnLivenessOptions {
  /** Aborts the turn; the error is also the abort reason. */
  onTimeout: (err: TurnInactivityError) => void;
  /** Inactivity budget in ms; <= 0 disables the guard. Default from env. */
  inactivityMs?: number;
  /** Override, for tests. */
  pollMs?: number;
  /** Override, for tests. */
  now?: () => number;
}

/** Watches one turn's activity: `touch()` on every sign of progress, `stop()` at close. */
export class TurnLiveness {
  private readonly inactivityMs: number;
  private readonly now: () => number;
  private lastActivity: number;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  /** True while the turn waits for a person: legitimate inactivity, not a hang. */
  private paused = false;
  tripped = false;

  constructor(private readonly opts: TurnLivenessOptions) {
    this.inactivityMs = opts.inactivityMs ?? resolveTurnInactivityMs();
    this.now = opts.now ?? (() => Date.now());
    this.lastActivity = this.now();
    if (this.inactivityMs <= 0) return; // disabled: no timer at all
    const pollMs = opts.pollMs ?? livenessPollMs(this.inactivityMs);
    // Ref'd on purpose: this timer is the guard itself. `begin()` stops it in a
    // `finally`, so it never outlives the turn; unref'ing it would let a process
    // with no other handles resolve while a turn is still stuck.
    this.timer = setInterval(() => this.poll(), pollMs);
  }

  touch(): void {
    this.lastActivity = this.now();
  }

  /** Suspends the guard while the turn waits for a person (a `clarify` question). */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.lastActivity = this.now();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private poll(): void {
    if (this.stopped || this.tripped || this.paused) return;
    if (this.now() - this.lastActivity < this.inactivityMs) return;
    // Revalidate against the most recent activity: a touch that landed while the
    // poll was queued must not be killed by a stale reading.
    if (this.now() - this.lastActivity < this.inactivityMs) return;
    this.tripped = true;
    const err = new TurnInactivityError(this.inactivityMs);
    log.error(`[liveness] ${err.message}; aborting the turn to free the session`);
    this.stop();
    this.opts.onTimeout(err);
  }
}
