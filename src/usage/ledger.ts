import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { log } from "../logger.js";

export type UsageOrigin = "chat" | "routine" | "subagent" | "system";
export type UsageOutcome = "ok" | "error" | "aborted";

export interface UsageEntry {
  at: string;
  day: string;
  origin: UsageOrigin;
  sessionId?: string;
  routineName?: string;
  provider: string;
  model: string;
  outcome: UsageOutcome;
  errorClass?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface UsageTotals {
  requests: number;
  ok: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface UsageSummary {
  from: string | null;
  to: string;
  totals: UsageTotals;
  byDay: Array<{ day: string } & UsageTotals>;
  byProviderModel: Array<{ provider: string; model: string } & UsageTotals>;
  byRoutine: Array<{ name: string } & UsageTotals>;
  bySession: Array<{ sessionId: string; name: string } & UsageTotals>;
  /** Which model each session used; work without a session is only in the other tables. */
  bySessionModel: Array<{ sessionId: string; name: string; provider: string; model: string } & UsageTotals>;
  byOrigin: Array<{ origin: UsageOrigin } & UsageTotals>;
}

export interface UsageSummaryOptions {
  now?: Date;
  sessionNames?: ReadonlyMap<string, string>;
  entries?: readonly UsageEntry[];
}

const ORIGINS: readonly UsageOrigin[] = ["chat", "routine", "subagent", "system"];
const OUTCOMES: readonly UsageOutcome[] = ["ok", "error", "aborted"];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function token(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function usagePath(dataDir: string): string {
  return join(resolve(dataDir), "usage.jsonl");
}

export function localDay(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseEntry(raw: unknown): UsageEntry | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const at = typeof rec["at"] === "string" ? rec["at"] : "";
  const rawDay = typeof rec["day"] === "string" ? rec["day"] : "";
  let day = DAY_RE.test(rawDay) ? rawDay : "";
  if (day === "" && at !== "" && Number.isFinite(Date.parse(at))) {
    day = localDay(new Date(at));
  }
  if (day === "") return undefined;
  const origin = ORIGINS.includes(rec["origin"] as UsageOrigin)
    ? (rec["origin"] as UsageOrigin)
    : "system";
  const outcome = OUTCOMES.includes(rec["outcome"] as UsageOutcome)
    ? (rec["outcome"] as UsageOutcome)
    : "error";
  const sessionId =
    typeof rec["sessionId"] === "string" && rec["sessionId"].trim() !== ""
      ? rec["sessionId"].trim()
      : undefined;
  const routineName =
    typeof rec["routineName"] === "string" && rec["routineName"].trim() !== ""
      ? rec["routineName"].trim()
      : undefined;
  const errorClass =
    typeof rec["errorClass"] === "string" && rec["errorClass"].trim() !== ""
      ? rec["errorClass"].trim().slice(0, 32)
      : undefined;
  return {
    at,
    day,
    origin,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(routineName !== undefined ? { routineName } : {}),
    provider: typeof rec["provider"] === "string" ? rec["provider"] : "",
    model: typeof rec["model"] === "string" ? rec["model"] : "",
    outcome,
    ...(outcome !== "ok" && errorClass !== undefined ? { errorClass } : {}),
    inputTokens: token(rec["inputTokens"]),
    outputTokens: token(rec["outputTokens"]),
    cacheReadTokens: token(rec["cacheReadTokens"]),
    cacheWriteTokens: token(rec["cacheWriteTokens"]),
  };
}

function parseLines(text: string): UsageEntry[] {
  const entries: UsageEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const parsed = parseEntry(JSON.parse(line));
      if (parsed !== undefined) entries.push(parsed);
    } catch {
      // A torn line from an interrupted append is skipped instead of hiding the rest.
    }
  }
  return entries;
}

/** Append one request to the local ledger. Errors are logged and never fail the turn. */
export function appendUsage(dataDir: string, entry: UsageEntry): void {
  const path = usagePath(dataDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (err) {
    log.warn(`[usage] could not append entry: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readUsageEntries(dataDir: string): UsageEntry[] {
  try {
    return parseLines(readFileSync(usagePath(dataDir), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`[usage] could not read ledger: ${err instanceof Error ? err.message : String(err)}`);
    }
    return [];
  }
}

/** Reads complete lines appended after a byte offset and returns the next offset. */
export function readUsageSince(
  dataDir: string,
  offset = 0,
): { entries: UsageEntry[]; nextOffset: number; startOffset: number } {
  let buffer: Buffer;
  try {
    buffer = readFileSync(usagePath(dataDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`[usage] could not read ledger: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { entries: [], nextOffset: 0, startOffset: 0 };
  }
  const start = Number.isInteger(offset) && offset > 0 && offset <= buffer.length ? offset : 0;
  const slice = buffer.subarray(start);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline < 0) return { entries: [], nextOffset: start, startOffset: start };
  const complete = slice.subarray(0, lastNewline + 1);
  return {
    entries: parseLines(complete.toString("utf8")),
    nextOffset: start + complete.length,
    startOffset: start,
  };
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    ok: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function addEntry(totals: UsageTotals, entry: UsageEntry): void {
  totals.requests += 1;
  if (entry.outcome === "ok") totals.ok += 1;
  else totals.failed += 1;
  totals.inputTokens += entry.inputTokens;
  totals.outputTokens += entry.outputTokens;
  totals.cacheReadTokens += entry.cacheReadTokens;
  totals.cacheWriteTokens += entry.cacheWriteTokens;
}

export function summarizeUsage(
  dataDir: string,
  days = 0,
  opts: UsageSummaryOptions = {},
): UsageSummary {
  const now = opts.now ?? new Date();
  const to = localDay(now);
  const from =
    days > 0 ? localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1))) : null;
  const entries = (opts.entries ?? readUsageEntries(dataDir)).filter(
    (entry) => from === null || (entry.day >= from && entry.day <= to),
  );
  const totals = emptyTotals();
  const byDay = new Map<string, UsageTotals>();
  const byProviderModel = new Map<string, { provider: string; model: string } & UsageTotals>();
  const byRoutine = new Map<string, { name: string } & UsageTotals>();
  const bySession = new Map<string, { sessionId: string } & UsageTotals>();
  const bySessionModel = new Map<string, UsageSummary["bySessionModel"][number]>();
  const byOrigin = new Map<UsageOrigin, UsageTotals>();

  for (const entry of entries) {
    addEntry(totals, entry);
    const day = byDay.get(entry.day) ?? emptyTotals();
    addEntry(day, entry);
    byDay.set(entry.day, day);
    const pairKey = `${entry.provider}\u0000${entry.model}`;
    const pair = byProviderModel.get(pairKey) ?? {
      provider: entry.provider,
      model: entry.model,
      ...emptyTotals(),
    };
    addEntry(pair, entry);
    byProviderModel.set(pairKey, pair);
    if (entry.routineName !== undefined) {
      const routine = byRoutine.get(entry.routineName) ?? {
        name: entry.routineName,
        ...emptyTotals(),
      };
      addEntry(routine, entry);
      byRoutine.set(entry.routineName, routine);
    }
    if (entry.sessionId !== undefined) {
      const session = bySession.get(entry.sessionId) ?? {
        sessionId: entry.sessionId,
        ...emptyTotals(),
      };
      addEntry(session, entry);
      bySession.set(entry.sessionId, session);
      const crossKey = `${entry.sessionId}\u0000${pairKey}`;
      const cross = bySessionModel.get(crossKey) ?? {
        sessionId: entry.sessionId,
        name: opts.sessionNames?.get(entry.sessionId) ?? entry.sessionId,
        provider: entry.provider,
        model: entry.model,
        ...emptyTotals(),
      };
      addEntry(cross, entry);
      bySessionModel.set(crossKey, cross);
    }
    const origin = byOrigin.get(entry.origin) ?? emptyTotals();
    addEntry(origin, entry);
    byOrigin.set(entry.origin, origin);
  }

  return {
    from,
    to,
    totals,
    byDay: [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, aggregate]) => ({ day, ...aggregate })),
    byProviderModel: [...byProviderModel.values()].sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    ),
    byRoutine: [...byRoutine.values()].sort((a, b) => a.name.localeCompare(b.name)),
    bySession: [...bySession.values()]
      .map((session) => ({
        sessionId: session.sessionId,
        name: opts.sessionNames?.get(session.sessionId) ?? session.sessionId,
        requests: session.requests,
        ok: session.ok,
        failed: session.failed,
        inputTokens: session.inputTokens,
        outputTokens: session.outputTokens,
        cacheReadTokens: session.cacheReadTokens,
        cacheWriteTokens: session.cacheWriteTokens,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.sessionId.localeCompare(b.sessionId)),
    bySessionModel: [...bySessionModel.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.sessionId.localeCompare(b.sessionId)
        || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    ),
    byOrigin: ORIGINS.flatMap((origin) => {
      const aggregate = byOrigin.get(origin);
      return aggregate === undefined ? [] : [{ origin, ...aggregate }];
    }),
  };
}
