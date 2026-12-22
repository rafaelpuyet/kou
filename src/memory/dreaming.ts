// Dreaming's night record: one dated folder at the root of the data dir, a durable log inside,
// and an index that says what each night left without opening every folder. The system prunes
// artifacts after seven days and never the log or the index.
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { MemoryOptions } from "./loader.js";
import { writeFileAtomic } from "../atomic.js";
import { resolveReal } from "../tools/paths.js";

export const DREAMING_KEEP_DAYS = 7;
export const DREAMING_INDEX_MAX_LINES = 500;
const DAY_MS = 86_400_000;
const INDEX_HEADER = "# Dreaming index\n";

/** Outside the memory folder on purpose: memory is what the person told us and what we keep
 * about them; this is the night analyst's work product, and mixing them makes both unreadable. */
export function dreamingRootFor(dataDir: string, _opts?: MemoryOptions): string {
  return join(resolve(dataDir), "dreaming");
}

export function verifiedDreamingRoot(dataDir: string, opts?: MemoryOptions): string {
  const expected = join(resolveReal(dataDir), "dreaming");
  if (relative(expected, resolveReal(dreamingRootFor(dataDir))) !== "") {
    throw new Error("Dreaming's root folder was redirected.");
  }
  return expected;
}

export function dreamingIndexPath(dataDir: string, opts?: MemoryOptions): string {
  return join(verifiedDreamingRoot(dataDir, opts), "index.md");
}

/** dd-mm-yyyy, the same shape the journal uses. */
export function dreamingDate(now = new Date()): string {
  return `${String(now.getDate()).padStart(2, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${now.getFullYear()}`;
}

function dateOfFolder(name: string): number | null {
  const legacy = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(name);
  const current = /^(\d{2})-(\d{2})-(\d{4})$/u.exec(name);
  const at = legacy !== null
    ? new Date(Number(legacy[1]), Number(legacy[2]) - 1, Number(legacy[3]))
    : current !== null
      ? new Date(Number(current[3]), Number(current[2]) - 1, Number(current[1]))
      : undefined;
  return at === undefined || Number.isNaN(at.getTime()) ? null : at.getTime();
}

export function isDatedDreamingFolder(name: string): boolean {
  return dateOfFolder(name) !== null;
}

/** Removes everything in the folders past the window except the log; without a log the folder
 * goes whole. The index lives at the root and is never touched. */
export async function pruneDreamingDrafts(
  dataDir: string,
  opts?: MemoryOptions,
  keepDays = DREAMING_KEEP_DAYS,
  now: Date = new Date(),
): Promise<string[]> {
  const root = verifiedDreamingRoot(dataDir, opts);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const cutoff = now.getTime() - Math.max(1, keepDays) * DAY_MS;
  const removed: string[] = [];
  for (const entry of entries) {
    // Legacy `YYYY-MM-DD` folders predate the log; leave them for a deliberate migration
    // instead of deleting proposals on the first night of the new format.
    if (!/^\d{2}-\d{2}-\d{4}$/u.test(entry.name)) continue;
    const at = dateOfFolder(entry.name);
    if (!entry.isDirectory() || at === null || at > cutoff) continue;
    const target = join(root, entry.name);
    try {
      if (relative(target, resolveReal(target)) !== "") continue;
      let keptLog = false;
      let removedAny = false;
      for (const child of await readdir(target, { withFileTypes: true })) {
        if (child.isFile() && child.name === "log.md") {
          keptLog = true;
          continue;
        }
        await rm(join(target, child.name), { recursive: true, force: true });
        removedAny = true;
      }
      if (!keptLog) {
        await rm(target, { recursive: true, force: true });
        removedAny = true;
      }
      if (removedAny) removed.push(entry.name);
    } catch {
      // A folder that cannot go is retried next night.
    }
  }
  return removed;
}

/** The runtime opens the night: index scaffold, dated folder and a log with its start time.
 * Best-effort on purpose: a record that fails must not take the run down with it. */
export async function ensureDreamingRun(
  dataDir: string,
  date: string,
  now: Date = new Date(),
  opts?: MemoryOptions,
): Promise<void> {
  try {
    const root = verifiedDreamingRoot(dataDir, opts);
    await mkdir(root, { recursive: true });
    await compactDreamingIndex(dataDir, opts, now);
    const index = dreamingIndexPath(dataDir, opts);
    const existing = await readFile(index, "utf-8").catch(() => null);
    if (existing === null) await writeFileAtomic(index, INDEX_HEADER);
    const folder = join(root, date);
    await mkdir(folder, { recursive: true });
    const log = join(folder, "log.md");
    const body = await readFile(log, "utf-8").catch(() => null);
    if (body === null) await writeFileAtomic(log, `# ${date} — started ${clock(now)}\n`);
    else if (/\n## (closed|unfinished) [^\n]+\s*$/u.test(body)) {
      await writeFileAtomic(log, `${body}\n## restarted ${clock(now)}\n`);
    }
  } catch {
    // The next run can still work from the journal and the folders that exist.
  }
}

/** The runtime closes the night even when the model did not. A `started` without a close is
 * what the next run reads as a run that fell through. */
export async function closeDreamingRun(
  dataDir: string,
  date: string,
  outcome: "ok" | string,
  now: Date = new Date(),
  opts?: MemoryOptions,
): Promise<void> {
  try {
    const log = join(verifiedDreamingRoot(dataDir, opts), date, "log.md");
    const body = await readFile(log, "utf-8").catch(() => null);
    if (body === null) return;
    if (/\n## (closed|unfinished) [^\n]+\s*$/u.test(body)) return;
    if (outcome === "ok" && /(?:^# [^\n]+ — started|\n## restarted) \d\d:\d\d\s*$/u.test(body)) {
      outcome = "missing review notes";
    }
    const line = outcome === "ok" ? `\n## closed ${clock(now)}\n` : `\n## unfinished ${outcome}\n`;
    await writeFileAtomic(log, body + line);
  } catch {
    // Best effort: the log already carries whatever the model wrote.
  }
}

function clock(now: Date): string {
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/** One line per item, the state carried by the latest line for that subject. When the index
 * passes its ceiling, old applied/rejected lines fold per month; the logs stay whole, so a
 * folded subject is still found by searching the night that named it. */
export async function compactDreamingIndex(dataDir: string, opts?: MemoryOptions, now: Date = new Date()): Promise<void> {
  try {
    const path = dreamingIndexPath(dataDir, opts);
    const body = await readFile(path, "utf-8").catch(() => null);
    if (body === null) return;
    const kept: string[] = [];
    const lastBySubject = new Map<string, number>();
    for (const line of body.split(/\r?\n/u)) {
      const fields = indexFields(line);
      if (fields === null) {
        kept.push(line);
        continue;
      }
      const key = fields.subject.toLowerCase();
      const previous = lastBySubject.get(key);
      if (previous !== undefined) kept[previous] = "";
      lastBySubject.set(key, kept.length);
      kept.push(line);
    }
    let compacted = kept.filter((line) => line !== "");
    if (compacted.length > DREAMING_INDEX_MAX_LINES) {
      const cutoff = now.getFullYear() - 1;
      const archived = new Map<string, number>();
      const rest: string[] = [];
      for (const line of compacted) {
        const fields = indexFields(line);
        const year = fields === null ? null : yearOf(fields.date);
        if (fields !== null && year !== null && year < cutoff && (fields.state === "applied" || fields.state === "rejected" || fields.state === "idea")) {
          const month = fields.date.slice(3);
          archived.set(month, (archived.get(month) ?? 0) + 1);
          continue;
        }
        rest.push(line);
      }
      for (const [month, count] of archived) {
        rest.push(`01-${month} | 00:00 | archived-${month} | archived | index.md | ${count} closed`);
      }
      compacted = rest;
    }
    const next = compacted.join("\n") + (compacted.length > 0 ? "\n" : "");
    if (next !== body) await writeFileAtomic(path, next);
  } catch {
    // A compacted index is an optimization; the current one stays readable.
  }
}

function indexFields(line: string): { date: string; hour: string; subject: string; state: string; path: string } | null {
  const parts = line.split("|").map((part) => part.trim());
  if (parts.length < 5) return null;
  const [date, hour, subject, state, path] = parts;
  if (!/^\d{2}-\d{2}-\d{4}$/u.test(date ?? "") || !/^\d{2}:\d{2}$/u.test(hour ?? "")) return null;
  if (subject === undefined || subject === "" || state === undefined || path === undefined) return null;
  return { date, hour, subject, state, path };
}

function yearOf(date: string): number | null {
  const year = Number(date.slice(6));
  return Number.isFinite(year) ? year : null;
}
