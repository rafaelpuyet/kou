import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withPathLock, writeFileAtomic } from "../../atomic.js";
import type { Incoming } from "../../gateway/channel.js";
import { log } from "../../logger.js";
import { defaultSessionId, getSession } from "../../session/sessions.js";
import { loadTodoItems, todoItemsFile } from "./todo-store.js";
import type { TodoItem } from "./todo-store.js";

export const TODO_FOLLOWUP_MESSAGE_NAME = "todo_followup";
export const TODO_FOLLOWUP_DEFAULT_MS = 30 * 60_000;
export const TODO_FOLLOWUP_DAILY_MS = 24 * 60 * 60_000;
export const TODO_FOLLOWUP_DEADLINE_LEAD_MS = 20 * 60_000;
export const TODO_FOLLOWUP_RETRY_BASE_MS = 30_000;
export const TODO_FOLLOWUP_RETRY_MAX_MS = 30 * 60_000;
export const TODO_FOLLOWUP_INTERVAL_MS = 60_000;

export interface TodoFollowupItemState {
  lastSuccessAt?: string;
  lastSuccessUpdatedAt?: string;
  lastCheckedNextCheckAt?: string;
  attempts?: number;
  nextAttemptAt?: string;
}

export interface TodoFollowupState {
  version: 1;
  items: Record<string, TodoFollowupItemState>;
}

export interface TodoFollowupDeps {
  dataDir: string;
  schedule: (msg: Incoming, shouldStart?: () => Promise<boolean>) => Promise<unknown>;
  channel?: string;
  user?: string;
  now?: () => Date | string | number;
  sessionExists?: (sessionId: string) => boolean | Promise<boolean>;
}

export interface TodoFollowupScheduler {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
}

interface ReviewSnapshot {
  updatedAt: string;
  triggeredNextCheckAt?: string;
}

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

export const todoFollowupStateFile = (dataDir: string): string => join(resolve(dataDir), "todo", "followup-state.json");

export const todoFollowupNotice = (ids: readonly string[]): string =>
  `Review these open todo items and continue their progress: ${ids.join(", ")}. Open them with todo get before acting.`;

export const todoFollowupRetryDelay = (attempts: number): number =>
  Math.min(TODO_FOLLOWUP_RETRY_MAX_MS, TODO_FOLLOWUP_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(attempts - 1, 6)));

export function parseIsoTimestamp(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (raw === undefined || raw === "") return undefined;
  const match = ISO_DATE_TIME.exec(raw);
  if (match === null) return undefined;
  const [, ys, mos, ds, hs, mis, ss = "0", , zone] = match;
  const year = Number(ys), month = Number(mos), day = Number(ds);
  if (month < 1 || month > 12 || Number(hs) > 23 || Number(mis) > 59 || Number(ss) > 59) return undefined;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (day < 1 || day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!) return undefined;
  if (zone !== "Z" && (Number(zone!.slice(1, 3)) > 23 || Number(zone!.slice(4, 6)) > 59)) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : ms;
}

const STATE_KEYS = ["lastSuccessAt", "lastSuccessUpdatedAt", "lastCheckedNextCheckAt", "nextAttemptAt"] as const;

function parseState(raw: string): TodoFollowupState {
  const data = JSON.parse(raw) as { items?: Record<string, unknown> } | null;
  const items: Record<string, TodoFollowupItemState> = {};
  for (const [id, value] of Object.entries(data?.items ?? {})) {
    if (typeof value !== "object" || value === null) continue;
    const source = value as Record<string, unknown>;
    const entry: TodoFollowupItemState = {};
    for (const key of STATE_KEYS) {
      const field = source[key];
      if (typeof field === "string" && field.trim() !== "") entry[key] = field;
    }
    const attempts = source["attempts"];
    if (typeof attempts === "number" && Number.isFinite(attempts) && attempts > 0) entry.attempts = Math.floor(attempts);
    if (Object.keys(entry).length > 0) items[id] = entry;
  }
  return { version: 1, items };
}

async function readState(path: string): Promise<TodoFollowupState> {
  try {
    return parseState(await readFile(path, "utf-8"));
  } catch (error) {
    if (error instanceof SyntaxError) log.warn("[todo-followup] ignoring corrupt followup state");
    return { version: 1, items: {} };
  }
}

async function writeState(path: string, state: TodoFollowupState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

export async function loadTodoFollowupState(dataDir: string): Promise<TodoFollowupState> {
  const path = todoFollowupStateFile(dataDir);
  return withPathLock(path, () => readState(path));
}

function deadlineTime(due: string | undefined): number | undefined {
  const raw = due?.trim() ?? "";
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw);
  if (ymd === null && dmy === null) return raw === "" ? undefined : parseIsoTimestamp(raw);
  const [year, month, day] = ymd !== null ? [ymd[1], ymd[2], ymd[3]] : [dmy![3], dmy![2], dmy![1]];
  return new Date(Number(year), Number(month) - 1, Number(day), 23, 59, 59, 999).getTime();
}

interface CheckTimes {
  firstFallback: number;
  deadline?: number;
  predeadline?: number;
}

function checkTimes(item: TodoItem, nowMs: number): CheckTimes {
  const reference = parseIsoTimestamp(item.updatedAt) ?? parseIsoTimestamp(item.createdAt) ?? nowMs;
  const regular = reference + TODO_FOLLOWUP_DEFAULT_MS;
  const deadline = deadlineTime(item.due);
  if (deadline === undefined) return { firstFallback: regular };
  if (deadline < reference) return { firstFallback: regular, deadline };
  const predeadline = Math.max(deadline - TODO_FOLLOWUP_DEADLINE_LEAD_MS, reference);
  return {
    firstFallback: Math.min(regular, reference + (deadline - reference) / 2, predeadline),
    deadline,
    predeadline,
  };
}

function eligibleAt(item: TodoItem, state: TodoFollowupItemState | undefined, nowMs: number): number {
  const entry = state ?? {};
  const { firstFallback, deadline, predeadline } = checkTimes(item, nowMs);
  const explicitRaw = item.nextCheckAt?.trim();
  const explicitMs = explicitRaw !== undefined && explicitRaw !== "" && explicitRaw !== entry.lastCheckedNextCheckAt
    ? parseIsoTimestamp(explicitRaw)
    : undefined;
  const lastSuccessAt = parseIsoTimestamp(entry.lastSuccessAt);
  const lastSuccess = lastSuccessAt !== undefined && entry.lastSuccessUpdatedAt === item.updatedAt
    ? lastSuccessAt
    : undefined;

  let fallback = firstFallback;
  if (lastSuccess !== undefined) {
    let nextAfterSuccess = lastSuccess + TODO_FOLLOWUP_DAILY_MS;
    if (deadline !== undefined && predeadline !== undefined && predeadline > lastSuccess) {
      nextAfterSuccess = Math.min(nextAfterSuccess, predeadline);
      const remaining = deadline - lastSuccess;
      if (explicitMs === undefined && deadline > lastSuccess && remaining / 2 >= TODO_FOLLOWUP_DEFAULT_MS) {
        nextAfterSuccess = Math.min(nextAfterSuccess, lastSuccess + Math.min(remaining / 2, TODO_FOLLOWUP_DAILY_MS));
      }
    }
    fallback = Math.max(firstFallback, nextAfterSuccess);
  }

  if (explicitMs !== undefined) {
    const predeadlinePending = predeadline !== undefined
      && (lastSuccess === undefined || lastSuccess < predeadline);
    if (predeadline !== undefined && predeadlinePending && explicitMs > predeadline) {
      return predeadline;
    }
    return explicitMs;
  }
  return fallback;
}

function isDue(item: TodoItem, state: TodoFollowupItemState | undefined, nowMs: number): boolean {
  const retryAt = parseIsoTimestamp(state?.nextAttemptAt);
  if (retryAt !== undefined && retryAt > nowMs) return false;
  return eligibleAt(item, state, nowMs) <= nowMs;
}

function sessionOf(item: TodoItem, defaultId: string): string {
  const bound = item.sessionId?.trim();
  return bound === undefined || bound === "" ? defaultId : bound;
}

function pruneState(state: TodoFollowupState, itemsById: Map<string, TodoItem>): boolean {
  let changed = false;
  for (const [id, entry] of Object.entries(state.items)) {
    const item = itemsById.get(id);
    if (item === undefined) { delete state.items[id]; changed = true; continue; }
    if (item.nextCheckAt === undefined && entry.lastCheckedNextCheckAt !== undefined) {
      delete entry.lastCheckedNextCheckAt;
      changed = true;
    }
    if (Object.keys(entry).length === 0) { delete state.items[id]; changed = true; }
  }
  return changed;
}

export function createTodoFollowupScheduler(deps: TodoFollowupDeps): TodoFollowupScheduler {
  const { schedule: scheduleFn } = deps;
  // A schedule without shouldStart cannot revalidate in its queue, so sessions run one by one.
  const queueAware = scheduleFn.length >= 2;
  const stateFile = todoFollowupStateFile(deps.dataDir);
  const channel = deps.channel ?? "internal";
  const user = deps.user ?? "me";
  const readNow = (): number => {
    const value = deps.now === undefined ? new Date() : deps.now();
    const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    return Number.isNaN(ms) ? Date.now() : ms;
  };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const exists = async (sessionId: string): Promise<boolean> => {
    if (deps.sessionExists !== undefined) return await deps.sessionExists(sessionId);
    try { return getSession(deps.dataDir, sessionId) !== undefined; } catch { return false; }
  };
  const loadItems = () => withPathLock(todoItemsFile(deps.dataDir), () => loadTodoItems(deps.dataDir));
  const loadMap = async (): Promise<Map<string, TodoItem>> =>
    new Map((await loadItems()).items.map((item) => [item.id, item]));
  const updateState = <T>(fn: (state: TodoFollowupState) => T): Promise<T> =>
    withPathLock(stateFile, async () => {
      const state = await readState(stateFile);
      const result = fn(state);
      await writeState(stateFile, state);
      return result;
    });

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlight = new Map<string, Promise<void>>();

  const selectDue = async (sessionId: string, candidateIds: readonly string[]): Promise<TodoItem[]> => {
    const [byId, state] = await Promise.all([loadMap(), readState(stateFile)]);
    const nowMs = readNow();
    const defaultId = defaultSessionId(deps.dataDir);
    return candidateIds
      .map((id) => byId.get(id))
      .filter((item): item is TodoItem =>
        item !== undefined && sessionOf(item, defaultId) === sessionId && isDue(item, state.items[item.id], nowMs));
  };

  const snapshotOf = (items: readonly TodoItem[]): Map<string, ReviewSnapshot> =>
    new Map(items.map((item) => {
      const explicit = item.nextCheckAt?.trim();
      return [item.id, { updatedAt: item.updatedAt, ...(explicit ? { triggeredNextCheckAt: explicit } : {}) }];
    }));

  const markSuccess = async (ids: readonly string[], snapshots: ReadonlyMap<string, ReviewSnapshot>): Promise<void> => {
    const byId = await loadMap();
    const doneMs = readNow();
    const doneAt = iso(doneMs);
    await updateState((state) => {
      pruneState(state, byId);
      for (const id of ids) {
        const snapshot = snapshots.get(id);
        const item = byId.get(id);
        if (snapshot === undefined || item === undefined) continue;
        const entry = state.items[id] ?? (state.items[id] = {});
        entry.lastSuccessAt = doneAt;
        entry.lastSuccessUpdatedAt = snapshot.updatedAt;
        delete entry.attempts;
        delete entry.nextAttemptAt;
        const explicit = item.nextCheckAt?.trim();
        const explicitMs = explicit !== undefined && explicit !== "" ? parseIsoTimestamp(explicit) : undefined;
        if (
          explicit !== undefined && explicit !== ""
          && explicit === snapshot.triggeredNextCheckAt
          && explicitMs !== undefined && explicitMs <= doneMs
        ) {
          entry.lastCheckedNextCheckAt = explicit;
        } else {
          delete entry.lastCheckedNextCheckAt;
        }
      }
    });
  };

  const markFailure = async (sessionId: string, ids: readonly string[], error: unknown): Promise<void> => {
    const failedAt = readNow();
    const byId = await loadMap();
    await updateState((state) => {
      pruneState(state, byId);
      for (const id of ids) {
        if (!byId.has(id)) continue;
        const entry = state.items[id] ?? (state.items[id] = {});
        const attempts = (entry.attempts ?? 0) + 1;
        entry.attempts = attempts;
        entry.nextAttemptAt = iso(failedAt + todoFollowupRetryDelay(attempts));
      }
    });
    log.warn(
      `[todo-followup] ${sessionId}: review of ${ids.join(", ")} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  };

  const runSession = async (sessionId: string, candidateIds: readonly string[]): Promise<void> => {
    const selected = await selectDue(sessionId, candidateIds);
    if (selected.length === 0 || stopped) return;
    if (!await exists(sessionId) || stopped) return;
    const ids = selected.map((item) => item.id);
    let snapshots = snapshotOf(selected);
    let admitted = false;
    let skipped = false;
    const shouldStart = async (): Promise<boolean> => {
      if (stopped) { skipped = true; return false; }
      const current = await selectDue(sessionId, ids);
      if (current.length !== ids.length || !await exists(sessionId)) { skipped = true; return false; }
      admitted = true;
      snapshots = snapshotOf(current);
      return true;
    };
    try {
      await scheduleFn({
        id: `todo-followup-${randomUUID()}`,
        user,
        channel,
        sessionId,
        name: TODO_FOLLOWUP_MESSAGE_NAME,
        text: todoFollowupNotice(ids),
      }, shouldStart);
    } catch (error) {
      if (!stopped && !skipped) await markFailure(sessionId, ids, error);
      return;
    }
    if (!stopped && (admitted || (!queueAware && !skipped))) await markSuccess(ids, snapshots);
  };

  const runTick = async (): Promise<void> => {
    if (stopped) return;
    const byId = await loadMap();
    const state = await readState(stateFile);
    if (pruneState(state, byId)) await updateState((current) => { pruneState(current, byId); });
    const nowMs = readNow();
    const defaultId = defaultSessionId(deps.dataDir);
    const groups = new Map<string, string[]>();
    for (const item of byId.values()) {
      if (!isDue(item, state.items[item.id], nowMs)) continue;
      const sessionId = sessionOf(item, defaultId);
      const ids = groups.get(sessionId);
      if (ids === undefined) groups.set(sessionId, [item.id]);
      else ids.push(item.id);
    }
    const startRun = (sessionId: string, ids: readonly string[]): Promise<void> => {
      let tracked: Promise<void>;
      tracked = runSession(sessionId, ids).finally(() => {
        if (inFlight.get(sessionId) === tracked) inFlight.delete(sessionId);
      });
      inFlight.set(sessionId, tracked);
      return tracked;
    };
    const runs: Promise<void>[] = [];
    for (const [sessionId, ids] of groups) {
      if (stopped) break;
      if (inFlight.has(sessionId)) continue;
      const run = startRun(sessionId, ids);
      if (!queueAware) await run;
      else runs.push(run);
    }
    if (runs.length > 0) await Promise.all(runs);
  };

  const logTickFailure = (error: unknown): void =>
    log.warn(`[todo-followup] tick failed: ${error instanceof Error ? error.message : String(error)}`);

  const tick = (): Promise<void> => runTick();

  return {
    start(): void {
      if (timer !== undefined) return;
      stopped = false;
      timer = setInterval(() => {
        void tick().catch(logTickFailure);
      }, TODO_FOLLOWUP_INTERVAL_MS);
      timer.unref?.();
      void tick().catch(logTickFailure);
    },
    stop(): void {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    tick,
  };
}

export function startTodoFollowup(deps: TodoFollowupDeps): TodoFollowupScheduler {
  const scheduler = createTodoFollowupScheduler(deps);
  scheduler.start();
  return scheduler;
}
