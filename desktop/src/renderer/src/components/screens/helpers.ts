import type { ConnectorReport, Routine } from "../../api/models";
import type { MessageKey } from "../../i18n/en";
import type { HostState } from "../../../../shared/types";

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function pairTargetUrl(url: string | null | undefined, code: string | null | undefined): string | null {
  const base = url?.trim().replace(/\/+$/, "");
  if (!base) return null;
  const clean = code?.trim();
  return clean ? `${base}/pair?code=${encodeURIComponent(clean)}` : base;
}

export function connectorOf(sourceId: string, reportId: string): string {
  return sourceId.includes(":") ? (sourceId.split(":")[0] || reportId) : reportId;
}

export function providerOfModel(model: string, fallback = "oc-go"): string {
  const [prefix] = model.split("/");
  return model.includes("/") && prefix ? prefix : fallback;
}

export function providerLabel(provider: { provider: string; name?: string }): string {
  return provider.name?.trim() || provider.provider;
}

export function levelLabel(level: string, t: Translate): string {
  switch (level) {
    case "minimal":
      return t("reasoning.minimal");
    case "low":
      return t("reasoning.low");
    case "medium":
      return t("reasoning.medium");
    case "high":
      return t("reasoning.high");
    case "xhigh":
      return t("reasoning.xhigh");
    case "none":
      return t("reasoning.none");
    default:
      return level;
  }
}

export function hostErrorKey(code: string | null | undefined): MessageKey | null {
  switch (code) {
    case "server-not-found":
      return "settings.serverErrorServerNotFound";
    case "spawn-failed":
      return "settings.serverErrorSpawnFailed";
    case "timeout":
      return "settings.serverErrorTimeout";
    case "give-up":
      return "settings.serverErrorGiveUp";
    case "unresponsive":
      return "settings.serverErrorUnresponsive";
    case "exited":
      return "settings.serverErrorExited";
    default:
      return null;
  }
}

export function hostErrorText(code: string | null | undefined, t: Translate): string {
  const key = hostErrorKey(code);
  if (key) return t(key);
  return code?.trim() ?? "";
}

export function serverStateKey(state: HostState): MessageKey {
  switch (state) {
    case "stopped":
      return "settings.serverStateStopped";
    case "starting":
      return "settings.serverStateStarting";
    case "running":
      return "settings.serverStateRunning";
    case "failed":
      return "settings.serverStateFailed";
    case "unavailable":
      return "settings.serverStateUnavailable";
  }
}


/** One plain-language line per provider account, mirroring the agreed onboarding grid. */
export function connectorStateText(report: ConnectorReport, t: Translate): string {
  const details = new Set<string>();
  for (const source of report.sources) {
    if (source.detail) details.add(source.detail);
  }
  if (report.detail) details.add(report.detail);
  if (details.has("session-expired")) {
    return t("connector.stateSessionExpired", { label: report.label });
  }
  if (details.has("no-credential")) {
    return t("connector.stateNoCredential", { label: report.label });
  }
  if (details.has("no-own-account")) {
    return t("connector.stateNoOwnAccount", { label: report.label });
  }
  if (details.has("system-store")) return t("connector.stateSystemStore");
  if (report.sources.some((source) => source.status === "ready")) return t("connector.stateReady");
  const statuses = new Set(report.sources.map((source) => source.status));
  if (statuses.has("unsupported")) return t("connector.stateUnsupported");
  if (statuses.has("unreadable")) return t("connector.stateUnreadable");
  if (!report.found) return t("connector.stateNotInstalled");
  return t("connector.stateNoUsable");
}

export function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const CRON = /^[\d*?][\w*/?,#-]*(?:\s+[\w*/?,#-]+){4,5}$/;
const DAILY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const INTERVAL = /^\*\/(\d{1,2}) \* \* \* \*$/;

export function routineCron(schedule: string): string | null {
  const value = schedule.trim();
  return CRON.test(value) ? value : null;
}

export type ScheduleDescription =
  | { kind: "none" }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "interval"; minutes: number }
  | { kind: "custom" }
  | { kind: "raw"; text: string };

export function describeSchedule(schedule: string): ScheduleDescription {
  const raw = schedule.trim();
  const cron = routineCron(raw);
  if (!cron) return raw ? { kind: "raw", text: raw } : { kind: "none" };
  const daily = DAILY.exec(cron);
  if (daily) return { kind: "daily", minute: Number(daily[1]), hour: Number(daily[2]) };
  const interval = INTERVAL.exec(cron);
  if (interval) return { kind: "interval", minutes: Number(interval[1]) };
  return { kind: "custom" };
}

export function routineNextMs(next: string, now = Date.now()): number | null {
  if (!next.trim()) return null;
  const parsed = Date.parse(next);
  if (Number.isNaN(parsed) || parsed < now) return null;
  return parsed;
}

export function sortRoutines<T extends Routine>(routines: T[], now = Date.now()): T[] {
  return [...routines].sort((a, b) => {
    if (a.paused !== b.paused) return a.paused ? 1 : -1;
    if (!a.paused) {
      const first = routineNextMs(a.next, now);
      const second = routineNextMs(b.next, now);
      if (first === null && second !== null) return 1;
      if (first !== null && second === null) return -1;
      if (first !== null && second !== null && first !== second) return first - second;
    }
    return a.name.localeCompare(b.name);
  });
}

export function featuredRoutine<T extends Routine>(routines: T[], now = Date.now()): T | null {
  return sortRoutines(routines, now).find((routine) => !routine.paused && routineNextMs(routine.next, now) !== null) ?? null;
}
