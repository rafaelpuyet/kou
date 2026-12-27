// Activity reports stay outside the searchable journal. The nightly close assembles them,
// for a 24-hour window ending at 03:50, without calling a model.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic, withPathLock } from "../atomic.js";
import { redact } from "../logger.js";
import { listSessions } from "../session/sessions.js";
import { journalDirFor, profileDir, type MemoryOptions } from "./loader.js";

export const JOURNAL_CUTOFF = { hour: 3, minute: 50 } as const;

export function localDate(d: Date = new Date()): string {
  const day = String(d.getDate()).padStart(2, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${day}-${m}-${d.getFullYear()}`;
}

export function localTime(d: Date = new Date()): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Parses the journal's dd-mm-yyyy date as local midnight. */
export function parseJournalDate(date: string): Date {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(date);
  if (match === null) return new Date(Number.NaN);
  return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
}

/** Latest 03:50 cutoff at or before now: the end of the newest closed journal window. */
export function latestJournalCutoff(now: Date): Date {
  const { hour, minute } = JOURNAL_CUTOFF;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (now.getTime() >= today.getTime()) return today;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute, 0, 0);
}

/** A journal dated dd-mm-yyyy covers from that date at 03:50 to the next day at 03:50. */
export function journalWindowEnd(date: string): Date {
  const day = parseJournalDate(date);
  return new Date(
    day.getFullYear(), day.getMonth(), day.getDate() + 1,
    JOURNAL_CUTOFF.hour, JOURNAL_CUTOFF.minute, 0, 0,
  );
}

export function journalPathFor(dataDir: string, date: string, opts?: MemoryOptions): string {
  return join(journalDirFor(dataDir, opts), `${date}.md`);
}

export function activityPathFor(dataDir: string, date: string, _opts?: MemoryOptions): string {
  return join(profileDir(dataDir), "activity", `${date}.md`);
}

function readOptional(path: string): Promise<string> {
  return readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

/** Report text cannot open a block or add metadata, in the activity file or in the journal. */
function inertBody(text: string): string {
  return text.replaceAll("<!--", "&lt;!--").replace(/^(?=## \d{2}[:-]\d{2})/gm, "\\");
}

export interface ActivityReportOptions {
  at?: Date;
  sessionId?: string;
  routine?: string;
  source?: string;
}

export async function appendActivityReport(
  dataDir: string,
  date: string,
  body: string,
  opts?: MemoryOptions,
  entryKey?: string,
  when?: Date | ActivityReportOptions,
): Promise<string> {
  const trimmed = redact(body).trim();
  if (trimmed === "") return "";
  const path = activityPathFor(dataDir, date, opts);
  await mkdir(dirname(path), { recursive: true });
  const at = when instanceof Date ? when : when?.at ?? new Date();
  const sessionId = (when instanceof Date ? undefined : when?.sessionId)?.trim() ?? "";
  const routine = (when instanceof Date ? undefined : when?.routine)?.trim() ?? "";
  const source = (when instanceof Date ? undefined : when?.source)?.trim() ?? "";
  const marker = entryKey === undefined ? "" : `<!-- ${entryKey} -->`;
  const sessionMarker = sessionId === "" ? "" : `<!-- session:${sessionId} -->`;
  const routineMarker = routine === "" ? "" : `<!-- routine:${routine} -->`;
  const sourceMarker = source === "" ? "" : `<!-- source:${source} -->`;
  const markers = [marker, sessionMarker, routineMarker, sourceMarker].filter((line) => line !== "").join("\n");
  const block = `\n## ${localTime(at)}\n\n${markers === "" ? "" : `${markers}\n\n`}${inertBody(trimmed)}\n`;
  // Read-modify-write: two concurrent appends must both land, not overwrite each other.
  return withPathLock(path, async () => {
    const existing = await readOptional(path);
    if (marker !== "" && existing.includes(marker)) return trimmed;
    await writeFileAtomic(path, existing + block);
    return trimmed;
  });
}

export interface ActivityEntry {
  at: Date;
  date: string;
  time: string;
  key?: string;
  sessionId?: string;
  routine?: string;
  source?: string;
  body: string;
}

/** Reads the blocks of one activity file: `## HH:MM`, comment metadata, then the report body. */
export function parseActivityFile(raw: string, date: string): ActivityEntry[] {
  const midnight = parseJournalDate(date);
  if (Number.isNaN(midnight.getTime())) return [];
  const heads = [...raw.matchAll(/^## (\d{2}):(\d{2})[ \t]*$/gm)];
  const entries: ActivityEntry[] = [];
  for (let i = 0; i < heads.length; i++) {
    const head = heads[i]!;
    const start = head.index! + head[0].length;
    const end = i + 1 < heads.length ? heads[i + 1]!.index! : raw.length;
    const at = new Date(
      midnight.getFullYear(), midnight.getMonth(), midnight.getDate(),
      Number(head[1]), Number(head[2]),
    );
    const lines = raw.slice(start, end).replace(/^\r?\n/, "").trimEnd().split(/\r?\n/);
    let pos = 0;
    let key: string | undefined;
    let sessionId: string | undefined;
    let routine: string | undefined;
    let source: string | undefined;
    while (pos < lines.length) {
      const line = lines[pos]!.trim();
      if (line === "") { pos++; continue; }
      const marker = /^<!--\s*(.*?)\s*-->$/.exec(line);
      if (marker === null) break;
      const tag = marker[1]!;
      const session = /^session:(.+)$/.exec(tag);
      const routineTag = /^routine:(.+)$/.exec(tag);
      const sourceTag = /^source:(.+)$/.exec(tag);
      if (session !== null) sessionId = session[1]!.trim();
      else if (routineTag !== null) routine = routineTag[1]!.trim();
      else if (sourceTag !== null) source = sourceTag[1]!.trim();
      else if (key === undefined) key = tag;
      pos++;
    }
    const body = lines.slice(pos).join("\n").trim();
    if (body === "") continue;
    entries.push({
      at,
      date,
      time: `${head[1]}:${head[2]}`,
      ...(key !== undefined ? { key } : {}),
      ...(sessionId !== undefined && sessionId !== "" ? { sessionId } : {}),
      ...(routine !== undefined && routine !== "" ? { routine } : {}),
      ...(source !== undefined && source !== "" ? { source } : {}),
      body,
    });
  }
  return entries;
}

/** Every activity block whose local timestamp falls inside [start, end). */
export async function readActivityWindow(
  dataDir: string,
  start: Date,
  end: Date,
): Promise<ActivityEntry[]> {
  const entries: ActivityEntry[] = [];
  const last = new Date(end.getTime() - 1);
  for (const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    cursor.getTime() <= last.getTime();
    cursor.setDate(cursor.getDate() + 1)) {
    const date = localDate(cursor);
    const raw = await readOptional(activityPathFor(dataDir, date));
    if (raw === "") continue;
    for (const entry of parseActivityFile(raw, date)) {
      if (entry.at.getTime() >= start.getTime() && entry.at.getTime() < end.getTime()) entries.push(entry);
    }
  }
  return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Older reports predate the source/routine markers; their body still names the origin. */
function entryOrigin(entry: ActivityEntry): { routine?: string; source: string } {
  if (entry.routine !== undefined || entry.source !== undefined) {
    return {
      ...(entry.routine !== undefined ? { routine: entry.routine } : {}),
      source: entry.source ?? "activity",
    };
  }
  const routine = /^\[(routine|notification):([^\]\s]+)\]/.exec(entry.body);
  if (routine !== null) return { routine: routine[2]!, source: routine[1]! };
  if (/^\[dreaming\]/.test(entry.body)) return { routine: "dreaming", source: "routine" };
  if (/^\[review\]/.test(entry.body)) return { source: "self-review" };
  if (/^\[chat\]/.test(entry.body)) return { source: "chat" };
  if (entry.key?.startsWith("execution outcomes:")) return { source: "routine" };
  return { source: "activity" };
}

function renderEntry(entry: ActivityEntry, sessions: ReadonlyMap<string, string>): string {
  const origin = entryOrigin(entry);
  const sessionName = entry.sessionId === undefined ? undefined : sessions.get(entry.sessionId);
  const sessionText = entry.sessionId === undefined
    ? "—"
    : sessionName === undefined || sessionName === "" || sessionName === entry.sessionId
      ? entry.sessionId
      : `${sessionName} (${entry.sessionId})`;
  const meta = `session: ${sessionText} · routine: ${origin.routine ?? "—"} · source: ${origin.source}`;
  return `## ${entry.date} ${entry.time}\n\n${meta}\n\n${inertBody(entry.body)}`;
}

export interface PublishJournalDayOptions {
  dataDir: string;
  date: string;
  start: Date;
  end: Date;
  memoryOpts?: MemoryOptions;
  /** True when the recorded server days prove Kou was offline during the window. */
  offline?: boolean;
}

/** Writes the journal of one date from the activity entries inside its window. */
export async function publishJournalDay(o: PublishJournalDayOptions): Promise<string> {
  const path = journalPathFor(o.dataDir, o.date, o.memoryOpts);
  return withPathLock(path, async () => {
    const existing = await readOptional(path);
    if (existing.trim() !== "") return existing;
    const sessions = new Map(listSessions(o.dataDir).map((session) => [session.id, session.name]));
    // A deleted chat leaves nothing in days still to be published.
    const entries = (await readActivityWindow(o.dataDir, o.start, o.end))
      .filter((entry) => entry.sessionId === undefined || sessions.has(entry.sessionId));
    let content: string;
    if (entries.length === 0) {
      const note = o.offline === true ? "Kou was offline. No activity." : "No activity recorded.";
      content = `# Journal\n\n${note}\n`;
    } else {
      const blocks = entries.map((entry) => renderEntry(entry, sessions));
      const window = `${localDate(o.start)} ${localTime(o.start)} -> ${localDate(o.end)} ${localTime(o.end)}`;
      content = `# Journal\n\n<!-- window ${window} -->\n\n${blocks.join("\n\n")}\n`;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, content);
    return content;
  });
}
