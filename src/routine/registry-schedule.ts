import { matchesRoutine, parseRoutine, nextRoutineRun, previousRoutineRun } from "./routine-expr.js";

export type Schedule =
  | { kind: "interval"; ms: number }
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; dayOfWeek: number; hour: number; minute: number }
  | { kind: "cron"; expr: string }
  | { kind: "once"; runAt: string }
  /** Runs on collected events only: no clock, no next run. */
  | { kind: "events" };

export function isOneShot(schedule: Schedule): schedule is { kind: "once"; runAt: string } {
  return schedule.kind === "once";
}

/** Next run strictly after `from`. */
export function nextRunAt(schedule: Schedule, from: Date = new Date()): Date | undefined {
  if (schedule.kind === "events") return undefined;
  if (schedule.kind === "once") {
    const d = new Date(schedule.runAt);
    if (Number.isNaN(d.getTime())) throw new Error("once runAt must be an ISO timestamp");
    return d;
  }
  if (schedule.kind === "interval") {
    if (!Number.isFinite(schedule.ms) || schedule.ms <= 0) {
      throw new Error("interval ms must be > 0");
    }
    return new Date(from.getTime() + Math.floor(schedule.ms));
  }
  if (schedule.kind === "hourly") {
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const next = new Date(from);
    next.setSeconds(0, 0);
    next.setMinutes(minute);
    if (next.getTime() <= from.getTime()) next.setHours(next.getHours() + 1);
    return next;
  }
  if (schedule.kind === "daily") {
    const hour = Math.min(23, Math.max(0, Math.floor(schedule.hour)));
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const next = new Date(from);
    next.setSeconds(0, 0);
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= from.getTime()) {
      next.setDate(next.getDate() + 1);
      next.setHours(hour, minute, 0, 0);
    }
    return next;
  }
  if (schedule.kind === "weekly") {
    const targetDay = Math.min(6, Math.max(0, Math.floor(schedule.dayOfWeek)));
    const hour = Math.min(23, Math.max(0, Math.floor(schedule.hour)));
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const next = new Date(from);
    next.setSeconds(0, 0);
    next.setHours(hour, minute, 0, 0);
    let diffDays = (targetDay - next.getDay() + 7) % 7;
    if (diffDays === 0 && next.getTime() <= from.getTime()) diffDays = 7;
    next.setDate(next.getDate() + diffDays);
    next.setHours(hour, minute, 0, 0);
    return next;
  }
  return nextRoutineRun(parseRoutine(schedule.expr), from);
}

/** Most recent scheduled occurrence at or before `now`; undefined for interval/events. */
export function previousRunAt(schedule: Schedule, now: Date = new Date()): Date | undefined {
  if (schedule.kind === "events" || schedule.kind === "interval") return undefined;
  if (schedule.kind === "once") {
    const d = new Date(schedule.runAt);
    if (Number.isNaN(d.getTime())) throw new Error("once runAt must be an ISO timestamp");
    return d;
  }
  if (schedule.kind === "hourly") {
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const prev = new Date(now);
    prev.setSeconds(0, 0);
    prev.setMinutes(minute);
    if (prev.getTime() > now.getTime()) prev.setHours(prev.getHours() - 1);
    return prev;
  }
  if (schedule.kind === "daily") {
    const hour = Math.min(23, Math.max(0, Math.floor(schedule.hour)));
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const prev = new Date(now);
    prev.setSeconds(0, 0);
    prev.setHours(hour, minute, 0, 0);
    if (prev.getTime() > now.getTime()) {
      prev.setDate(prev.getDate() - 1);
      prev.setHours(hour, minute, 0, 0);
    }
    return prev;
  }
  if (schedule.kind === "weekly") {
    const targetDay = Math.min(6, Math.max(0, Math.floor(schedule.dayOfWeek)));
    const hour = Math.min(23, Math.max(0, Math.floor(schedule.hour)));
    const minute = Math.min(59, Math.max(0, Math.floor(schedule.minute)));
    const prev = new Date(now);
    prev.setSeconds(0, 0);
    prev.setHours(hour, minute, 0, 0);
    let diffDays = (prev.getDay() - targetDay + 7) % 7;
    if (diffDays === 0 && prev.getTime() > now.getTime()) diffDays = 7;
    prev.setDate(prev.getDate() - diffDays);
    prev.setHours(hour, minute, 0, 0);
    return prev;
  }
  const fields = parseRoutine(schedule.expr);
  const minute = new Date(now.getTime());
  minute.setSeconds(0, 0);
  if (matchesRoutine(fields, minute)) return minute;
  return previousRoutineRun(fields, now);
}

/** One uncomputable schedule must not take the plan down: the job stays without a next run. */
export function computeNextRunAt(schedule: Schedule, from: Date = new Date()): Date | undefined {
  try {
    return nextRunAt(schedule, from);
  } catch {
    return undefined;
  }
}

export function computePreviousRunAt(schedule: Schedule, now: Date): Date | undefined {
  try {
    return previousRunAt(schedule, now);
  } catch {
    return undefined;
  }
}

export function parseSince(since: string | undefined): number | undefined {
  if (since === undefined) return undefined;
  const ms = Date.parse(since);
  return Number.isNaN(ms) ? undefined : ms;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** A routine reads at a glance: "every day 08:30", "every 6 h", "Mondays 09:00". */
export function describeSchedule(schedule: Schedule): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  switch (schedule.kind) {
    case "interval": {
      const minutes = Math.round(schedule.ms / 60_000);
      if (minutes >= 60 && minutes % 60 === 0) return `every ${minutes / 60} h`;
      return `every ${minutes} min`;
    }
    case "hourly":
      return `hourly at minute ${two(schedule.minute)}`;
    case "daily":
      return `every day ${two(schedule.hour)}:${two(schedule.minute)}`;
    case "weekly":
      return `${WEEKDAYS[schedule.dayOfWeek] ?? "?"} ${two(schedule.hour)}:${two(schedule.minute)}`;
    case "cron":
      return schedule.expr;
    case "events":
      return "on event";
    case "once": {
      // An instant reads, not decrypts: "once, 31/10 13:00".
      const at = new Date(schedule.runAt);
      if (Number.isNaN(at.getTime())) return "once";
      const day = String(at.getDate()).padStart(2, "0");
      const month = String(at.getMonth() + 1).padStart(2, "0");
      return `once, ${day}/${month} ${two(at.getHours())}:${two(at.getMinutes())}`;
    }
  }
}
