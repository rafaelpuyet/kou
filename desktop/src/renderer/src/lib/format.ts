export function intlLocale(locale: "en" | "es"): string {
  return locale === "es" ? "es-AR" : "en-US";
}

export function formatClock(atMs: number, locale: "en" | "es"): string {
  if (!atMs) return "";
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(atMs));
  } catch {
    return "";
  }
}

/** The date at the edge of a row, the same everywhere: 21-12-26 in Spanish and 12/21/26 in English. */
export function formatShortDate(atMs: number, locale: "en" | "es"): string {
  if (locale === "en") return new Intl.DateTimeFormat("en-US", { dateStyle: "short" }).format(atMs);
  const date = new Date(atMs);
  return [date.getDate(), date.getMonth() + 1, date.getFullYear() % 100].map((part) => String(part).padStart(2, "0")).join("-");
}

export function dayKey(atMs: number): string {
  const date = new Date(atMs);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function isSameDay(aMs: number, bMs: number): boolean {
  return dayKey(aMs) === dayKey(bMs);
}

export function formatDayLabel(
  atMs: number,
  locale: "en" | "es",
  labels: { today: string; yesterday: string },
  now = Date.now(),
): string {
  const date = new Date(atMs);
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  if (isSameDay(atMs, now)) return labels.today;
  if (isSameDay(atMs, yesterday.getTime())) return labels.yesterday;
  const sameYear = date.getFullYear() === today.getFullYear();
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), {
      weekday: "long",
      day: "numeric",
      month: "long",
      ...(sameYear ? {} : { year: "numeric" }),
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

/** Short time for a list: the hour today, then yesterday, the weekday and the date. */
export function formatListTime(atMs: number, locale: "en" | "es", yesterday: string, now = Date.now()): string {
  if (isSameDay(atMs, now)) return formatClock(atMs, locale);
  if (isSameDay(atMs, now - 86_400_000)) return yesterday;
  if (now - atMs >= 6 * 86_400_000) return formatShortDate(atMs, locale);
  const text = new Intl.DateTimeFormat(intlLocale(locale), { weekday: "long" }).format(atMs);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When something happens next: today or tomorrow by name, later by date. */
export function formatUpcoming(atMs: number, locale: "en" | "es", now = Date.now()): string {
  const days = [0, 1].find((ahead) => isSameDay(atMs, now + ahead * 86_400_000));
  if (days === undefined) return `${formatShortDate(atMs, locale)}, ${formatClock(atMs, locale)}`;
  const day = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric: "auto" }).format(days, "day");
  return `${day.charAt(0).toUpperCase()}${day.slice(1)}, ${formatClock(atMs, locale)}`;
}

export function formatRelative(atMs: number, locale: "en" | "es", now = Date.now()): string {
  if (!atMs) return "";
  const diff = atMs - now;
  const abs = Math.abs(diff);
  const formatter = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric: "auto" });
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (abs < minute) return formatter.format(Math.round(diff / 1000), "second");
  if (abs < hour) return formatter.format(Math.round(diff / minute), "minute");
  if (abs < day) return formatter.format(Math.round(diff / hour), "hour");
  if (abs < 7 * day) return formatter.format(Math.round(diff / day), "day");
  return formatShortDate(atMs, locale);
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


export function formatNextRun(next: string, locale: "en" | "es"): string {
  if (!next) return "";
  const parsed = Date.parse(next);
  if (Number.isNaN(parsed)) return next;
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(parsed));
  } catch {
    return next;
  }
}

/** Reads the due formats the todo tool accepts: YYYY-MM-DD, DD-MM-YYYY and anything Date.parse knows. */
export function parseDueDate(due: string | null | undefined): number | null {
  if (!due) return null;
  const value = due.trim();
  if (!value) return null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(value);
  if (iso) {
    const date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }
  const dayFirst = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(value);
  if (dayFirst) {
    const date = new Date(Number(dayFirst[3]), Number(dayFirst[2]) - 1, Number(dayFirst[1]));
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function formatDueDate(due: string | null | undefined, locale: "en" | "es"): string {
  if (!due) return "";
  const at = parseDueDate(due);
  return at === null ? due : formatShortDate(at, locale);
}

export function formatMoney(amount: number, currency: string, locale: "en" | "es"): string {
  // The computer's own region writes its currency as the person sees it in shops.
  const region = typeof navigator !== "undefined" && navigator.language?.startsWith(`${locale}-`) ? navigator.language : intlLocale(locale);
  try {
    return new Intl.NumberFormat(region, { style: "currency", currency, minimumFractionDigits: Number.isInteger(amount) ? 0 : undefined }).format(amount);
  } catch {
    return `${amount} ${currency}`.trim();
  }
}
