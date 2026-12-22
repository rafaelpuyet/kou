import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { withPathLock } from "../../atomic.js";
import { getRecord, parseRecordRef, resolveTodoRecordRefs } from "../../record/store.js";
import { appendMessages } from "../../session/store.js";
import { defaultSessionId } from "../../session/sessions.js";
import { currentRunOwner, currentRunScope, onRunEnd } from "../run-scope.js";
import { listTodoItems, loadTodoItems, saveTodoItems, todoItemsFile } from "./todo-store.js";
import type { TodoItem } from "./todo-store.js";
import { parseIsoTimestamp, TODO_FOLLOWUP_MESSAGE_NAME } from "./todo-followup.js";

export const TODO_REVIEW_OWNER_PREFIX = `${TODO_FOLLOWUP_MESSAGE_NAME}:`;

export type { TodoItem, TodoStore } from "./todo-store.js";

interface TodoToolDeps {
  dataDir: string;
  now?: () => string;
}

const ActionEnum = z.enum(["add", "list", "get", "update", "delete", "notify"]);

const InputSchema = z.object({
  action: ActionEnum.optional().describe("Action to perform (default: list)"),
  id: z.string().min(1).max(16).optional().describe("Item id (t-1, t-2, …)"),
  reserve: z.boolean().optional()
    .describe("With get: reserve this item for the current run before acting on it."),
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().max(4000).optional()
    .describe("What has to be done: source, next step and who can pick it up."),
  context: z.string().max(2000).optional()
    .describe("A dated update appended to the item's context; never overwrites earlier lines."),
  expectedUpdatedAt: z.string().optional().describe("If supplied, update or delete only if the item still has this updatedAt value."),
  due: z.string().max(30).optional()
    .describe("Due date or latest date to list: an exact ISO timestamp with timezone when the time matters, otherwise a date (YYYY-MM-DD preferred; DD-MM-YYYY also accepted)."),
  nextCheckAt: z.string().max(80).optional()
    .describe("Optional ISO time for the next proactive check; empty string clears it and uses the fallback."),
  record: z.string().max(320).optional()
    .describe('Optional record reference "set/identifier"; empty string removes it'),
  resolution: z.string().min(1).max(2000).optional()
    .describe("Required when deleting: how the item was resolved, in a paragraph or less."),
});

type Input = z.infer<typeof InputSchema>;

function nowISO(deps: TodoToolDeps): string {
  return deps.now ? deps.now() : new Date().toISOString();
}

function monotonicUpdatedAt(previous: string, now: string): string {
  const previousTime = Date.parse(previous);
  return Date.parse(now) <= previousTime ? new Date(previousTime + 1).toISOString() : now;
}

function boundSessionId(dataDir: string): string {
  const scoped = currentRunScope()?.chatSessionId?.trim();
  return scoped !== undefined && scoped !== "" ? scoped : defaultSessionId(dataDir);
}

function nextCheckValue(raw: string): { value?: string; error?: string } {
  const value = raw.trim();
  if (value === "") return {};
  if (parseIsoTimestamp(value) === undefined) {
    return { error: "nextCheckAt must be an ISO date-time with a timezone" };
  }
  return { value };
}

function actorName(): string {
  const scope = currentRunScope();
  if (scope?.routineName !== undefined && scope.routineName.trim() !== "") return scope.routineName;
  return scope?.worker === true || scope?.nonInteractive === true ? "worker" : "base";
}

function appendLine(current: string | undefined, line: string): string {
  if (line.trim() === "") return current ?? "";
  return current === undefined || current.trim() === "" ? line : `${current}\n${line}`;
}

function contextLine(now: string, text: string): string {
  return `[${now.slice(0, 16).replace("T", " ")} · ${actorName()}] ${text.trim()}`;
}

function isIsolatedTodoReview(): boolean {
  const scope = currentRunScope();
  return scope?.routineName?.startsWith(TODO_REVIEW_OWNER_PREFIX) === true
    && scope.sessionId?.startsWith("todo-review-") === true;
}

async function appendTodoNotice(
  dataDir: string, event: "created" | "edited" | "closed", item: TodoItem, actor: string, at: string,
): Promise<boolean> {
  if (actor === "base" || isIsolatedTodoReview()) return false;
  try {
    const text = (value: string): string => value.replace(/\s+/g, " ").trim();
    // The notice belongs to the session the worker is bound to; a worker without one falls back
    // to the default session.
    const sessionId = currentRunScope()?.chatSessionId ?? defaultSessionId(dataDir);
    await appendMessages(dataDir, sessionId, [{
      role: "user",
      name: "todo",
      at,
      content: `[todo ${event}] ${item.id} · ${text(item.title)} · ${text(item.due ?? "no due date")} · by: ${text(actor)}`,
    }]);
    return true;
  } catch {
    return false;
  }
}

/** Every close is durable, including one made from the base chat. */
async function appendClose(
  dataDir: string,
  item: TodoItem,
  resolution: string,
  actor: string,
  now: string,
): Promise<void> {
  const dir = join(dataDir, "todo");
  await mkdir(dir, { recursive: true });
  await appendFile(
    join(dir, "closures.jsonl"),
    `${JSON.stringify({
      id: item.id,
      title: item.title,
      content: item.content ?? "",
      context: item.context ?? "",
      due: item.due ?? null,
      record: item.record ?? null,
      resolution,
      actor,
      closedAt: now,
    })}\n`,
    "utf8",
  );
}

/** A todo may point at a record; an empty value removes the pointer. */
async function resolveTodoRecord(
  dataDir: string,
  value: string,
): Promise<{ ref?: string; error?: string }> {
  try {
    parseRecordRef(value);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const record = await getRecord(dataDir, value, { withTodos: false });
  if (record === undefined) return { error: `record not found: ${value}` };
  return { ref: record.ref };
}

async function withResolvedRecords(dataDir: string, items: readonly TodoItem[]): Promise<TodoItem[]> {
  const refs = items.flatMap((item) => item.record === undefined ? [] : [item.record]);
  const resolved = await resolveTodoRecordRefs(dataDir, refs);
  return items.map((item) => item.record === undefined
    ? item
    : { ...item, record: resolved.get(item.record) ?? item.record });
}

const RESERVATION_TTL_MS = 30 * 60_000;

interface TodoReservation {
  owner: symbol;
  expiresAt: number;
}

const reservations = new Map<string, TodoReservation>();

function reservationKey(dataDir: string, id: string): string {
  return `${todoItemsFile(dataDir)}\0${id}`;
}

function nowMs(deps: TodoToolDeps): number {
  const parsed = Date.parse(nowISO(deps));
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function activeReservation(key: string, now: number): TodoReservation | undefined {
  const reservation = reservations.get(key);
  if (reservation === undefined) return undefined;
  if (reservation.expiresAt <= now) {
    reservations.delete(key);
    return undefined;
  }
  return reservation;
}

function busyResult(id: string): { error: string; busy: true } {
  return { error: `todo ${id} is reserved by another run`, busy: true };
}

function reservedByOther(deps: TodoToolDeps, id: string): boolean {
  const reservation = activeReservation(reservationKey(deps.dataDir, id), nowMs(deps));
  return reservation !== undefined && reservation.owner !== currentRunOwner();
}

function reserveItem(deps: TodoToolDeps, id: string, owner: symbol): boolean {
  const key = reservationKey(deps.dataDir, id);
  const now = nowMs(deps);
  const existing = activeReservation(key, now);
  if (existing !== undefined && existing.owner !== owner) return false;
  if (existing !== undefined) {
    existing.expiresAt = now + RESERVATION_TTL_MS;
    return true;
  }
  reservations.set(key, { owner, expiresAt: now + RESERVATION_TTL_MS });
  onRunEnd(() => {
    if (reservations.get(key)?.owner === owner) reservations.delete(key);
  });
  return true;
}

export function createTodoTool(deps: TodoToolDeps): Tool {
  return tool({
    description:
      "Manages the TODO list (add, list, get, update, delete, notify). " +
      "`content` is what has to be done; `context` is a dated log that only grows; `due` is the deadline; " +
      "`nextCheckAt` is an optional ISO time for a proactive check (empty clears it). " +
      "An item may point to a record with record: \"set/identifier\"; get returns that record. " +
      "There is no status or priority: an item exists while open, and deleting it closes it. " +
      "Deleting requires a resolution. Worker changes add a passive notice to the base session. " +
      "`get` with reserve: true holds an exclusive in-memory reservation for the current run until it ends; " +
      "competing reservations, updates, deletes and notify calls return busy, while plain reads and list stay available.",
    inputSchema: zodSchema(InputSchema),
    execute: async (input: Input) => {
      if ((input.action ?? "list") === "get" && input.reserve === true && currentRunOwner() === undefined) {
        return { error: "reserve requires an active run" };
      }
      return withPathLock(todoItemsFile(deps.dataDir), async () => {
      const action = input.action ?? "list";
      const store = await loadTodoItems(deps.dataDir);

      if (action === "list") {
        const items = await withResolvedRecords(deps.dataDir, listTodoItems(store.items, input.due));
        return { total: items.length, items };
      }

      if (action === "add") {
        const title = input.title?.trim() ?? "";
        if (title === "") return { error: "missing title" };
        let record: string | undefined;
        if (input.record !== undefined && input.record.trim() !== "") {
          const resolved = await resolveTodoRecord(deps.dataDir, input.record.trim());
          if (resolved.error !== undefined) return { error: resolved.error };
          record = resolved.ref;
        }
        const check = input.nextCheckAt === undefined ? {} : nextCheckValue(input.nextCheckAt);
        if (check.error !== undefined) return { error: check.error };
        const now = nowISO(deps);
        const id = `t-${store.next_id}`;
        const item: TodoItem = {
          id,
          title,
          ...(input.content !== undefined ? { content: input.content.trim() } : {}),
          ...(input.context !== undefined && input.context.trim() !== ""
            ? { context: contextLine(now, input.context) }
            : {}),
          ...(input.due !== undefined ? { due: input.due.trim() } : {}),
          ...(check.value !== undefined ? { nextCheckAt: check.value } : {}),
          sessionId: boundSessionId(deps.dataDir),
          ...(record !== undefined ? { record } : {}),
          createdAt: now,
          updatedAt: now,
        };
        store.items.push(item);
        store.next_id += 1;
        await saveTodoItems(deps.dataDir, store);
        await appendTodoNotice(deps.dataDir, "created", item, actorName(), now);
        return { ok: true, created: id, item };
      }

      if (action === "get") {
        if (!input.id) return { error: "missing id" };
        const item = store.items.find((i) => i.id === input.id);
        if (!item) return { error: `item not found: ${input.id}` };
        if (input.reserve === true) {
          const owner = currentRunOwner();
          if (owner === undefined) return { error: "reserve requires an active run" };
          if (!reserveItem(deps, input.id, owner)) return busyResult(input.id);
        }
        if (item.record === undefined) return { ok: true, item };
        const [current = item] = await withResolvedRecords(deps.dataDir, [item]);
        const ref = current.record ?? item.record;
        const record = await getRecord(deps.dataDir, ref, { withTodos: false });
        return {
          ok: true,
          item: current,
          ...(record === undefined ? { record_missing: ref } : { record }),
        };
      }

      if (action === "update" || action === "delete") {
        if (!input.id) return { error: "missing id" };
        const idx = store.items.findIndex((i) => i.id === input.id);
        if (idx === -1) return { error: `item not found: ${input.id}` };
        if (reservedByOther(deps, input.id)) return busyResult(input.id);
        const current = store.items[idx]!;
        if (input.expectedUpdatedAt !== undefined && current.updatedAt !== input.expectedUpdatedAt) {
          return { error: "Read the current item again. It changed since the supplied updatedAt." };
        }
        if (action === "delete") {
          const resolution = input.resolution?.trim() ?? "";
          if (resolution === "") return { error: "a close needs a resolution" };
          const actor = actorName();
          const now = nowISO(deps);
          try {
            await appendClose(deps.dataDir, current, resolution, actor, now);
          } catch (error) {
            return { error: `could not write the close record: ${error instanceof Error ? error.message : String(error)}` };
          }
          store.items.splice(idx, 1);
          await saveTodoItems(deps.dataDir, store);
          const contextAdded = await appendTodoNotice(deps.dataDir, "closed", current, actor, now);
          return { ok: true, deleted: input.id, title: current.title, resolution, closed_logged: true, context_added: contextAdded };
        }
        const now = nowISO(deps);
        if (input.title !== undefined) {
          const title = input.title.trim();
          if (title === "") return { error: "missing title" };
          current.title = title;
        }
        if (input.content !== undefined) {
          if (input.content.trim() === "") {
            delete current.content;
          } else {
            current.content = input.content.trim();
          }
        }
        if (input.context !== undefined && input.context.trim() !== "") {
          current.context = appendLine(current.context, contextLine(now, input.context));
        }
        if (input.due !== undefined) {
          if (input.due.trim() === "") {
            delete current.due;
          } else {
            current.due = input.due.trim();
          }
        }
        if (input.nextCheckAt !== undefined) {
          const check = nextCheckValue(input.nextCheckAt);
          if (check.error !== undefined) return { error: check.error };
          if (check.value === undefined) {
            delete current.nextCheckAt;
          } else {
            current.nextCheckAt = check.value;
          }
        }
        if (current.sessionId === undefined || current.sessionId.trim() === "") {
          current.sessionId = defaultSessionId(deps.dataDir);
        }
        if (input.record !== undefined) {
          if (input.record.trim() === "") {
            delete current.record;
          } else {
            const resolved = await resolveTodoRecord(deps.dataDir, input.record.trim());
            if (resolved.error !== undefined) return { error: resolved.error };
            current.record = resolved.ref;
          }
        }
        current.updatedAt = monotonicUpdatedAt(current.updatedAt, now);
        store.items[idx] = current;
        await saveTodoItems(deps.dataDir, store);
        await appendTodoNotice(deps.dataDir, "edited", current, actorName(), current.updatedAt);
        const [item = current] = await withResolvedRecords(deps.dataDir, [current]);
        return { ok: true, updated: input.id, item };
      }

      if (action === "notify") {
        if (!input.id) return { error: "missing id" };
        const idx = store.items.findIndex((i) => i.id === input.id);
        if (idx === -1) return { error: `item not found: ${input.id}` };
        if (reservedByOther(deps, input.id)) return busyResult(input.id);
        const current = store.items[idx]!;
        const now = nowISO(deps);
        const updatedAt = monotonicUpdatedAt(current.updatedAt, now);
        current.context = appendLine(current.context, contextLine(updatedAt, "notified the owner"));
        current.updatedAt = updatedAt;
        store.items[idx] = current;
        await saveTodoItems(deps.dataDir, store);
        return { ok: true, notified: input.id, at: updatedAt };
      }

      return { error: `unrecognized action: ${action}` };
      });
    },
  });
}
