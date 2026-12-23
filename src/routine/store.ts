import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic, withPathLock } from "../atomic.js";
import { canChooseRoutineProfile, defineRoutineJob } from "./jobs.js";
import type { RoutineJobDef } from "./jobs.js";
import { defaultRoutineRecords, defaultJournalCloseRecord, JOURNAL_CLOSE_NAME, DREAMING_NAME, DREAMING_PROMPT } from "./defaults.js";
import { readPathRepairs, type RoutinePathRepair } from "./path-repair.js";
import { ABSOLUTE_MAX_ENTRIES, deleteState, readRawState, restoreRawState } from "./state.js";
import type { RoutineNotifications } from "./notifications-config.js";
import { isValidModelProfileId } from "../llm/model-profiles.js";

export interface RoutineJobRecord extends RoutineJobDef {
  paused: boolean;
  /** System routines are always active. */
  system?: boolean;
  /** In-process code (journal close, compaction), not an agent job; backfilled on boot. */
  internal?: boolean;
  pathRepairs?: RoutinePathRepair[];
  createdAt: string;
  updatedAt: string;
}

export function routineJobsFile(dataDir: string): string {
  // Persisted path kept at "cron" so stores written before the rename still load.
  return join(resolve(dataDir), "cron", "jobs.json");
}

async function ensureRoutineJobsFile(dataDir: string): Promise<string> {
  const path = routineJobsFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  try {
    await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    await writeFileAtomic(path, "[]\n");
  }
  return path;
}

/** Seeds factory defaults once: if the store exists (even with the job removed by the user),
 * it is never re-seeded. */
export async function seedDefaultRoutineJobs(dataDir: string): Promise<boolean> {
  const path = routineJobsFile(dataDir);
  // Existence check and seed are one read-modify-write: a second caller must see the store
  // the first one created, not seed over it.
  return withPathLock(path, async () => {
    try {
      await readFile(path, "utf-8");
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, `${JSON.stringify(defaultRoutineRecords(), null, 2)}\n`);
    return true;
  });
}

/** Runs on every boot, unlike the clean-install seed, so an older install picks the routine
 * up; existing records are untouched, so a routine the user paused stays paused. */
export async function ensureInternalRoutineJobs(dataDir: string): Promise<string[]> {
  // Serialized with every other mutation: a backfill cannot resurrect a record an edit changed.
  return withPathLock(routineJobsFile(dataDir), async () => {
    const path = await ensureRoutineJobsFile(dataDir);
    const records = parseJobsJson(await readFile(path, "utf-8"), true);
    let changed = false;
    for (const job of records) {
      if (job.system && job.paused) {
        job.paused = false;
        changed = true;
      }
    }
    const known = new Set(records.map((r) => r.name ?? ""));
    const added: string[] = [];
    for (const def of defaultRoutineRecords()) {
      const name = def.name ?? "";
      if (def.system !== true || name === "" || known.has(name)) continue;
      records.push(def);
      known.add(name);
      added.push(name);
    }
    if (added.length > 0 || changed) await saveRoutineJobs(dataDir, records);
    return added;
  });
}

/** Throws when the record cannot describe a job at all (the loader skips those). */
function normalizeRecord(v: unknown): RoutineJobRecord {
  if (typeof v !== "object" || v === null) throw new Error("corrupted job: not an object");
  const o = v as unknown as Record<string, unknown>;
  const internal = o["internal"] === true;
  const system = o["system"] === true;
  const factoryDreaming = system && !internal && o["name"] === DREAMING_NAME;
  const hasPayload =
    internal || factoryDreaming ||
    typeof o["prompt"] === "string" ||
    typeof o["message"] === "string" ||
    (typeof o["view"] === "object" && o["view"] !== null) ||
    typeof o["script"] === "string" ||
    (Array.isArray(o["skills"]) && o["skills"].length > 0);
  if (typeof o["name"] !== "string" || !hasPayload || typeof o["schedule"] !== "object" || o["schedule"] === null) {
    throw new Error("corrupted job: missing name/prompt/schedule");
  }
  const rawName = o["name"] as string;
  const schedule = o["schedule"] as RoutineJobDef["schedule"];
  const oldDreamingClock = factoryDreaming && schedule.kind === "daily" && schedule.hour === 4 && schedule.minute === 0;
  const base = defineRoutineJob({
    name: rawName,
    ...(typeof o["title"] === "string" && o["title"].trim() ? { title: o["title"].trim() } : {}),
    schedule: (system && internal && rawName === JOURNAL_CLOSE_NAME) || oldDreamingClock
      ? defaultJournalCloseRecord().schedule
      : schedule,
    prompt: factoryDreaming ? DREAMING_PROMPT : typeof o["prompt"] === "string" ? o["prompt"] : "",
    ...(typeof o["message"] === "string" ? { message: o["message"] } : {}),
    ...(typeof o["view"] === "object" && o["view"] !== null && !system && !internal
      ? { view: o["view"] as RoutineJobDef["view"] } : {}),
    ...(typeof o["context"] === "string" && o["context"].trim() !== "" ? { context: o["context"] } : {}),
    ...(Array.isArray(o["skills"]) ? { skills: o["skills"] as string[] } : {}),
    ...(typeof o["script"] === "string" ? { script: o["script"] as string } : {}),
    ...(o["noAgent"] === true ? { noAgent: true } : {}),
    ...(o["notifications"] !== undefined && o["notifications"] !== null
      ? { notifications: o["notifications"] as RoutineNotifications } : {}),
    ...(typeof o["sessionId"] === "string" && o["sessionId"].trim() !== "" && !system && !internal
      ? { sessionId: o["sessionId"].trim() } : {}),
    ...(typeof o["profile"] === "string" && isValidModelProfileId(o["profile"].trim())
      ? { profile: o["profile"].trim() } : {}),
    ...(internal ? { internal: true } : {}),
  });
  const rawMax = o["stateMaxEntries"];
  if (typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0) {
    (base as unknown as Record<string, unknown>)["stateMaxEntries"] = Math.min(Math.floor(rawMax), ABSOLUTE_MAX_ENTRIES);
  }
  const paused = o["paused"] === true;
  const storedCreatedAt = typeof o["createdAt"] === "string" ? o["createdAt"] : undefined;
  const storedUpdatedAt = typeof o["updatedAt"] === "string" ? o["updatedAt"] : undefined;
  const fallback = base.schedule.kind === "once"
    ? storedCreatedAt ?? storedUpdatedAt ?? "1970-01-01T00:00:00.000Z"
    : new Date().toISOString();
  const createdAt = storedCreatedAt ?? fallback;
  const updatedAt = storedUpdatedAt ?? fallback;
  const pathRepairs = readPathRepairs(o["pathRepairs"]);
  return {
    ...base,
    paused,
    ...(system ? { system: true } : {}),
    ...(pathRepairs !== undefined ? { pathRepairs } : {}),
    createdAt,
    updatedAt,
  };
}

function parseJobsJson(raw: string, migrating = false): RoutineJobRecord[] {
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("jobs.json corrupted: invalid JSON");
  }
  const list: unknown[] = Array.isArray(data)
    ? data
    : typeof data === "object" && data !== null
      ? Object.values(data as Record<string, unknown>)
      : [];
  if (!Array.isArray(data) && (typeof data !== "object" || data === null)) {
    throw new Error("jobs.json corrupted: expected array or map");
  }
  const seen = new Set<string>();
  const out: RoutineJobRecord[] = [];
  for (const item of list) {
    // Isolate bad records: one junk entry must not take down every job.
    let r: RoutineJobRecord;
    try {
      r = normalizeRecord(item);
      if (r.system && !migrating) r.paused = false;
    } catch {
      continue;
    }
    const key = r.name ?? "";
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export async function loadRoutineJobs(dataDir: string): Promise<RoutineJobRecord[]> {
  const path = await ensureRoutineJobsFile(dataDir);
  const raw = await readFile(path, "utf-8");
  return parseJobsJson(raw);
}

export function routineJobVersion(record: RoutineJobRecord): string {
  return JSON.stringify(normalizeRecord(record));
}

export async function deleteRoutineJob(dataDir: string, name: string, version: string): Promise<boolean> {
  const path = routineJobsFile(dataDir);
  return withPathLock(path, async () => {
    const records = await loadRoutineJobs(dataDir);
    const next = records.filter((r) => r.name !== name || routineJobVersion(r) !== version);
    if (next.length === records.length) return false;
    await saveRoutineJobs(dataDir, next);
    return true;
  });
}

/** Same effect as editing the routine from chat. An empty profile follows the bound session again. */
export async function setRoutineProfile(dataDir: string, name: string, profile: string): Promise<RoutineJobRecord[] | undefined> {
  return withPathLock(routineJobsFile(dataDir), async () => {
    const records = await loadRoutineJobs(dataDir);
    const record = records.find((job) => job.name === name);
    if (record === undefined || !canChooseRoutineProfile(record)) return undefined;
    if ((record.profile ?? "") === profile) return records;
    if (profile === "") delete record.profile;
    else record.profile = profile;
    record.updatedAt = new Date().toISOString();
    await saveRoutineJobs(dataDir, records);
    return records;
  });
}

export interface SavedRoutine {
  record: RoutineJobRecord;
  state?: string;
}

/** Removes the non-system routines bound to a session, with their state, once `save` has kept a
 * copy. System routines have no session and are never touched. */
export async function takeRoutines(dataDir: string, sessionId: string, save: (items: SavedRoutine[]) => void): Promise<void> {
  await withPathLock(routineJobsFile(dataDir), async () => {
    const records = await loadRoutineJobs(dataDir);
    const doomed = records.filter((record) => record.sessionId === sessionId && record.system !== true);
    if (doomed.length === 0) return;
    save(await Promise.all(doomed.map(async (record) => {
      const state = record.name === undefined ? undefined : await readRawState(dataDir, record.name);
      return { record, ...(state !== undefined ? { state } : {}) };
    })));
    await saveRoutineJobs(dataDir, records.filter((record) => !doomed.includes(record)));
    for (const record of doomed) {
      if (record.name !== undefined) await deleteState(dataDir, record.name).catch(() => undefined);
    }
  });
}

/** Restored routines start counting now, so occurrences missed meanwhile never run. A one-shot
 * whose time passed comes back paused. */
export async function restoreRoutines(dataDir: string, items: readonly SavedRoutine[], now = new Date()): Promise<void> {
  if (items.length === 0) return;
  await withPathLock(routineJobsFile(dataDir), async () => {
    const records = await loadRoutineJobs(dataDir);
    const names = new Set(items.map(({ record }) => record.name));
    for (const { record, state } of items) {
      const base = record.name ?? "";
      const restored = (job: RoutineJobRecord): boolean => job.sessionId === record.sessionId
        && job.createdAt === record.createdAt && (job.name === base
          || (/-\d+$/.exec(job.name ?? "")?.index === base.length && job.name?.startsWith(base) === true && !names.has(job.name)));
      if (records.some(restored)) continue;
      let name = base;
      for (let copy = 2; records.some((job) => job.name === name); copy += 1) name = `${base}-${copy}`;
      const missed = record.schedule.kind === "once" && Date.parse(record.schedule.runAt) <= now.getTime();
      if (state !== undefined) await restoreRawState(dataDir, name, state);
      records.push({ ...record, name, updatedAt: now.toISOString(), ...(missed ? { paused: true } : {}) });
    }
    await saveRoutineJobs(dataDir, records);
  });
}

export async function saveRoutineJobs(dataDir: string, records: RoutineJobRecord[]): Promise<void> {
  const path = routineJobsFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const serialized = `${JSON.stringify(records, null, 2)}\n`;
  await writeFileAtomic(path, serialized);
}
