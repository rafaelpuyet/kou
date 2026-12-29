import type { ConnectorReport, ModelCatalog, ModelProvider, Routine } from "../../api/models";
import type { MessageKey } from "../../i18n/en";
import type { HostState } from "../../../../shared/types";
import { formatClock } from "../../lib/format";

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

/** Charged per request: it is never picked by default, and the person is told where it is chosen. */
export const PAY_PER_USE_PROVIDER = "opencode-zen";

const OPENCODE_SERVICES: Record<string, string> = { "oc-go": "Go", opencode: "Go", [PAY_PER_USE_PROVIDER]: "Zen" };

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  chatgpt: "ChatGPT",
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
  deepseek: "DeepSeek",
  google: "Google",
  grok: "Grok",
  nvidia: "NVIDIA",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  qwen: "Qwen",
  xai: "xAI",
};

/** OpenCode is several providers inside and one for the person: this is the mark that tells them apart. */
export function providerService(provider: string): string {
  return OPENCODE_SERVICES[provider] ?? "";
}

export function providerGroup(provider: string): string {
  return providerService(provider) ? "OpenCode" : (PROVIDER_NAMES[provider] ?? provider.replace(/^custom-/, ""));
}

export function providerName(provider: string): string {
  return [providerGroup(provider), providerService(provider)].filter(Boolean).join(" ");
}

/** A `provider/model` reference as the person reads it. */
export function modelName(ref: string): string {
  const provider = providerOfModel(ref, "");
  return providerName(provider) !== provider ? `${providerName(provider)} / ${ref.slice(provider.length + 1)}` : ref;
}

export function providerOfModel(model: string, fallback = "oc-go"): string {
  const [prefix] = model.split("/");
  return model.includes("/") && prefix ? prefix : fallback;
}

export function providerLabel(provider: Pick<ModelProvider, "name" | "label">): string {
  return provider.label?.trim() || providerName(provider.name);
}

/** The levels the provider publishes for a model, if it does. */
export function modelLevels(catalog: ModelCatalog | null, id: string): string[] | undefined {
  return catalog?.providers.flatMap((provider) => provider.models).find((model) => model.id === id)?.reasoningLevels;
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
    case "max":
      return t("reasoning.max");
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
const HOURS = /^0 \*\/(\d{1,2}) \* \* \*$/;
const HOURLY = /^(\d{1,2}) \* \* \* \*$/;
const WEEKLY = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7](?:[,-][0-7])*)$/;
const MONTHLY = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/;
const INTERVAL = /^\*\/(\d{1,2}) \* \* \* \*$/;

export function routineCron(schedule: string): string | null {
  const value = schedule.trim();
  return CRON.test(value) ? value : null;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** The server words its schedules in English; each one is read back to show it in the app language. */
function describeServerText(text: string): ScheduleDescription {
  const clock = /^(every day|\w+day) (\d{2}):(\d{2})$/.exec(text);
  if (clock) {
    const at = { hour: Number(clock[2]), minute: Number(clock[3]) };
    const day = WEEKDAYS.indexOf(clock[1] ?? "");
    if (day >= 0) return { kind: "weekly", days: [day], ...at };
    if (clock[1] === "every day") return { kind: "daily", ...at };
  }
  const every = /^every (\d+) (h|min)$/.exec(text);
  if (every) return every[2] === "h" ? { kind: "hours", hours: Number(every[1]) } : { kind: "interval", minutes: Number(every[1]) };
  const hourly = /^hourly at minute (\d{2})$/.exec(text);
  if (hourly) return { kind: "hourly", minute: Number(hourly[1]) };
  if (text === "on event") return { kind: "event" };
  if (/^once\b/.test(text)) return { kind: "once" };
  return { kind: "raw", text };
}

type ScheduleDescription =
  | { kind: "none" }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "interval"; minutes: number }
  | { kind: "hours"; hours: number }
  | { kind: "hourly"; minute: number }
  | { kind: "weekly"; days: number[]; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number }
  | { kind: "event" }
  | { kind: "once" }
  | { kind: "custom" }
  | { kind: "raw"; text: string };

function describeSchedule(schedule: string): ScheduleDescription {
  const raw = schedule.trim();
  const cron = routineCron(raw);
  if (!cron) return raw ? describeServerText(raw) : { kind: "none" };
  const daily = DAILY.exec(cron);
  if (daily) return { kind: "daily", minute: Number(daily[1]), hour: Number(daily[2]) };
  const interval = INTERVAL.exec(cron);
  if (interval) return { kind: "interval", minutes: Number(interval[1]) };
  const hours = HOURS.exec(cron);
  if (hours) return { kind: "hours", hours: Number(hours[1]) };
  const hourly = HOURLY.exec(cron);
  if (hourly) return { kind: "hourly", minute: Number(hourly[1]) };
  const monthly = MONTHLY.exec(cron);
  if (monthly) return { kind: "monthly", minute: Number(monthly[1]), hour: Number(monthly[2]), day: Number(monthly[3]) };
  const weekly = WEEKLY.exec(cron);
  if (weekly) return { kind: "weekly", minute: Number(weekly[1]), hour: Number(weekly[2]), days: weekdays(weekly[3] ?? "") };
  return { kind: "custom" };
}

/** `1-5` or `1,3` as the days it names, starting on Monday; Sunday is both 0 and 7. */
function weekdays(field: string): number[] {
  const named = field.split(",").flatMap((part) => {
    const [first = 0, last = first] = part.split("-").map(Number);
    return Array.from({ length: Math.max(0, last - first) + 1 }, (_, index) => first + index);
  });
  return [1, 2, 3, 4, 5, 6, 0].filter((day) => named.includes(day) || (day === 0 && named.includes(7)));
}

export function scheduleText({ schedule, eventIntervalMs }: Routine, t: Translate, locale: "en" | "es"): string {
  if (eventIntervalMs) return t("routines.event");
  const description = describeSchedule(schedule);
  switch (description.kind) {
    case "none":
      return t("routines.scheduleNone");
    case "daily": {
      const time = formatClock(
        new Date(2000, 0, 1, description.hour, description.minute).getTime(),
        locale,
      );
      return t("routines.scheduleDaily", { time });
    }
    case "interval":
      return t("routines.scheduleInterval", { minutes: description.minutes });
    case "hours":
      return t("routines.scheduleHours", { hours: description.hours });
    case "hourly":
      return t("routines.scheduleHourly", { minute: String(description.minute).padStart(2, "0") });
    case "weekly":
    case "monthly": {
      const time = formatClock(new Date(2000, 0, 1, description.hour, description.minute).getTime(), locale);
      if (description.kind === "monthly") return t("routines.scheduleMonthly", { day: description.day, time });
      if (description.days.join() === "1,2,3,4,5") return t("routines.scheduleWorkdays", { time });
      const name = new Intl.DateTimeFormat(locale, { weekday: "long" });
      const day = new Intl.ListFormat(locale).format(description.days.map((index) => name.format(new Date(2023, 0, 1 + index))));
      return t("routines.scheduleWeekly", { day: day.charAt(0).toUpperCase() + day.slice(1), time });
    }
    case "event":
      return t("routines.event");
    case "once":
      return t("routines.scheduleOnce");
    case "custom":
      return t("routines.scheduleCustom");
    case "raw": {
      const first = description.text.charAt(0).toUpperCase();
      return `${first}${description.text.slice(1)}`;
    }
  }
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

/** A removed provider takes the name the person gave it: only the ones Kou knows can still be named. */
export function goneProviderText(provider: string, t: Translate): string {
  const name = providerName(provider);
  return name === provider ? t("settings.providerGoneUnnamed") : t("settings.providerGone", { name });
}
