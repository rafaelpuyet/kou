import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withPathLock, writeFileAtomic } from "../../atomic.js";
import { log } from "../../logger.js";

export interface TodoItem {
  id: string;              // auto "t-1", "t-2"...
  title: string;
  /** What has to be done, durable. */
  content?: string;
  /** Dated updates, one per line; append-only. */
  context?: string;
  due?: string;
  /** Explicit time for the next proactive check; absent uses the scheduler fallback. */
  nextCheckAt?: string;
  /** Chat session this item belongs to; absent legacy items use the profile default. */
  sessionId?: string;
  /** Optional record reference: "set/identifier". */
  record?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TodoStore {
  next_id: number;
  items: TodoItem[];
}

export function todoItemsFile(dataDir: string): string {
  return join(resolve(dataDir), "todo", "items.json");
}

export function listTodoItems(items: readonly TodoItem[], due?: string) {
  const comparableDate = (date: string): string => date.trim().replace(/^(\d{2})-(\d{2})-(\d{4})$/, "$3-$2-$1");
  const before = due === undefined ? "" : comparableDate(due);
  return items
    .filter((item) => before === "" || (item.due !== undefined && comparableDate(item.due) <= before))
    .map(({ id, title, content, due: itemDue, nextCheckAt, sessionId, record, createdAt, updatedAt }) => ({
      id,
      title,
      ...(content === undefined ? {} : { content }),
      ...(itemDue === undefined ? {} : { due: itemDue }),
      ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(record === undefined ? {} : { record }),
      createdAt,
      updatedAt,
    }));
}

function emptyStore(): TodoStore {
  return { next_id: 1, items: [] };
}

async function ensureTodoFile(dataDir: string): Promise<string> {
  const path = todoItemsFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  try {
    await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writeFileAtomic(path, `${JSON.stringify(emptyStore(), null, 2)}\n`);
  }
  return path;
}

function stringField(o: Record<string, unknown>, name: string): string | undefined {
  const value = o[name];
  if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}

/** Throws on corrupt data so the loader skips it. */
function normalizeItem(v: unknown): TodoItem {
  if (typeof v !== "object" || v === null) throw new Error("not an object");
  const o = v as Record<string, unknown>;
  const title = stringField(o, "title");
  if (typeof o["id"] !== "string" || title === undefined) {
    throw new Error("missing id or title");
  }
  const now = new Date().toISOString();
  const content = stringField(o, "content");
  const context = stringField(o, "context");
  const due = stringField(o, "due");
  const nextCheckAt = stringField(o, "nextCheckAt");
  const sessionId = stringField(o, "sessionId");
  const record = stringField(o, "record");
  return {
    id: o["id"] as string,
    title,
    ...(content !== undefined ? { content } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(due !== undefined ? { due } : {}),
    ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(record !== undefined ? { record } : {}),
    createdAt: stringField(o, "createdAt") ?? now,
    updatedAt: stringField(o, "updatedAt") ?? now,
  };
}

function parseTodoJson(raw: string, path: string): TodoStore {
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("items.json corrupted: invalid JSON");
  }
  if (typeof data !== "object" || data === null) {
    throw new Error("items.json corrupted: expected object");
  }
  const obj = data as Record<string, unknown>;
  const nextId = typeof obj["next_id"] === "number" && Number.isFinite(obj["next_id"])
    ? Math.max(1, Math.floor(obj["next_id"] as number))
    : 1;
  const rawItems = Array.isArray(obj["items"]) ? obj["items"] : [];
  const seen = new Set<string>();
  const items: TodoItem[] = [];
  let skipped = 0;
  for (const entry of rawItems) {
    try {
      const item = normalizeItem(entry);
      if (item.id === "" || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    } catch {
      skipped += 1;
    }
  }
  // Never drop an entry in silence: the next save persists only what survived, so
  // the warning is the only trace the malformed line leaves.
  if (skipped > 0) {
    log.warn(`[todo] ${path}: skipped ${skipped} malformed item(s); fix the file to keep them`);
  }
  return { next_id: nextId, items };
}

export async function loadTodoItems(dataDir: string): Promise<TodoStore> {
  const path = await ensureTodoFile(dataDir);
  const raw = await readFile(path, "utf-8");
  return parseTodoJson(raw, path);
}

/** Removes the items bound to a session once `save` has kept a copy. */
export async function takeTodoItems(dataDir: string, sessionId: string, save: (items: TodoItem[]) => void): Promise<void> {
  await withPathLock(todoItemsFile(dataDir), async () => {
    const store = await loadTodoItems(dataDir);
    const taken = store.items.filter((item) => item.sessionId?.trim() === sessionId);
    if (taken.length === 0) return;
    save(taken);
    await saveTodoItems(dataDir, { ...store, items: store.items.filter((item) => !taken.includes(item)) });
  });
}

export async function restoreTodoItems(dataDir: string, items: readonly TodoItem[]): Promise<void> {
  if (items.length === 0) return;
  await withPathLock(todoItemsFile(dataDir), async () => {
    const store = await loadTodoItems(dataDir);
    const present = new Set(store.items.map((item) => item.id));
    store.items.push(...items.filter((item) => !present.has(item.id)));
    await saveTodoItems(dataDir, store);
  });
}

export async function saveTodoItems(dataDir: string, store: TodoStore): Promise<void> {
  const path = todoItemsFile(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const serialized = `${JSON.stringify(store, null, 2)}\n`;
  await writeFileAtomic(path, serialized);
}
