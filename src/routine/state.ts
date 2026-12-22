// Per-job state: a rotating log of summaries that survives across runs, in
// state/<name>.json under the data dir.
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic, withPathLock } from "../atomic.js";

export type RoutineLogStatus = "success" | "failed";

export interface StateEntry {
  summary: string;
  timestamp: string;
  status?: RoutineLogStatus;
}

export interface RoutineState {
  entries: StateEntry[];
}

const DEFAULT_MAX_ENTRIES = 5;
export const ABSOLUTE_MAX_ENTRIES = 20;
export const DIGEST_PREFIX = "For digest: ";
export const DIGEST_WINDOW_MS = 14 * 86_400_000;

function keepRecentEntries(entries: StateEntry[], cap: number, timestamp: string): StateEntry[] {
  const digest = (entry: StateEntry): boolean => entry.summary.startsWith(DIGEST_PREFIX);
  const recent = new Set(entries.filter((entry) => !digest(entry)).slice(-cap));
  const pending = new Map<string, StateEntry>();
  const since = Date.parse(timestamp) - DIGEST_WINDOW_MS;
  for (const entry of entries) {
    if (digest(entry) && Date.parse(entry.timestamp) >= since && !pending.has(entry.summary)) pending.set(entry.summary, entry);
  }
  const retained = new Set([...pending.values()].slice(-ABSOLUTE_MAX_ENTRIES));
  return entries.filter((entry) => recent.has(entry) || retained.has(entry));
}

export function effectiveMaxEntries(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return DEFAULT_MAX_ENTRIES;
  return Math.min(Math.floor(n), ABSOLUTE_MAX_ENTRIES);
}

export function stateFilePath(dataDir: string, name: string): string {
  return join(resolve(dataDir), "routine", "state", `${name}.json`);
}

/** A missing file is empty state; an unreadable or corrupt one is a hard error —
 * never an empty state, which the next `logState` would overwrite as wiped history. */
export async function loadState(dataDir: string, name: string): Promise<RoutineState> {
  const path = stateFilePath(dataDir, name);
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { entries: [] };
    throw new Error(`routine state unreadable: ${path}`, { cause: err });
  }
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`routine state corrupted: invalid JSON in ${path}`);
  }
  if (typeof data !== "object" || data === null || !Array.isArray((data as Record<string, unknown>)["entries"])) {
    throw new Error(`routine state corrupted: expected { entries: [] } in ${path}`);
  }
  const entries = ((data as Record<string, unknown>)["entries"] as unknown[]).filter(
    (e): e is StateEntry =>
      typeof e === "object" &&
      e !== null &&
      typeof (e as Record<string, unknown>)["summary"] === "string" &&
      typeof (e as Record<string, unknown>)["timestamp"] === "string",
  );
  return { entries };
}

async function writeState(dataDir: string, name: string, state: RoutineState): Promise<void> {
  const path = stateFilePath(dataDir, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

export async function logState(
  dataDir: string,
  name: string,
  summary: string,
  maxEntries: number = DEFAULT_MAX_ENTRIES,
  now?: () => string,
  status?: RoutineLogStatus,
): Promise<RoutineState> {
  return withPathLock(stateFilePath(dataDir, name), async () => {
    const state = await loadState(dataDir, name);
    const timestamp = now ? now() : new Date().toISOString();
    state.entries.push({ summary, timestamp, ...(status !== undefined ? { status } : {}) });
    state.entries = keepRecentEntries(state.entries, effectiveMaxEntries(maxEntries), timestamp);
    await writeState(dataDir, name, state);
    return state;
  });
}

export async function clearState(dataDir: string, name: string): Promise<void> {
  await withPathLock(stateFilePath(dataDir, name), () => writeState(dataDir, name, { entries: [] }));
}

export async function readRawState(dataDir: string, name: string): Promise<string | undefined> {
  return readFile(stateFilePath(dataDir, name), "utf-8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
}

export async function restoreRawState(dataDir: string, name: string, raw: string): Promise<void> {
  const path = stateFilePath(dataDir, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, raw);
}

export async function deleteState(dataDir: string, name: string): Promise<void> {
  const path = stateFilePath(dataDir, name);
  await rm(path, { force: true });
}

/** Chronological block for prompt injection, empty when there are no entries;
 * over `charCap` the oldest entries are dropped first. */
export function formatStateForPrompt(entries: StateEntry[], charCap: number = 1500): string {
  if (entries.length === 0) return "";
  const lines: string[] = [];
  for (const e of entries) {
    const date = e.timestamp.slice(0, 10);
    const status = e.status !== undefined ? ` [${e.status}]` : "";
    lines.push(`- [${date}]${status} ${e.summary}`);
  }
  while (lines.length > 0) {
    const block = `## Previous run state\n${lines.join("\n")}`;
    if (block.length <= charCap) return block;
    if (lines.length === 1) {
      const suffix = "… (see routine get_state)";
      return charCap > suffix.length ? block.slice(0, charCap - suffix.length) + suffix : "";
    }
    lines.shift();
  }
  return "";
}
