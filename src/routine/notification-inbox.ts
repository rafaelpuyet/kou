import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sha256Hex } from "../hash.js";
import { withDb } from "../session/store.js";
import type { RoutineNotifications } from "./notifications-config.js";

const EventId = z.string().trim().min(1).max(256);
const Timestamp = z.iso.datetime({ offset: true });
const BatchEvent = z.strictObject({
  id: EventId,
  group: EventId.optional(),
  at: Timestamp,
  snapshot: z.string().trim().min(1).max(4_000),
});
const Batch = z.strictObject({
  cursor: z.string().max(2_048).optional(),
  events: z.array(BatchEvent).max(100),
});
const MAX_BATCH_BYTES = 512 * 1024;
const DISPATCH_EVENT_LIMIT = 8;
const DISPATCH_SNAPSHOT_LIMIT = 600;

export type NotificationBatchEvent = z.infer<typeof BatchEvent>;
export type NotificationEvent = { id: string; at: string; snapshot: string };
export type NotificationBatch = z.infer<typeof Batch>;

export interface NotificationInboxJob {
  name: string;
  createdAt: string;
  notifications?: RoutineNotifications;
}

export interface NotificationCase {
  id: string;
  revision: number;
  group: string;
  openedAt: number;
  dueAt: number;
  events: NotificationEvent[];
}

function inboxKey(dataDir: string, job: NotificationInboxJob): string {
  const script = job.notifications?.scriptPath;
  if (script === undefined) throw new Error("This routine has no notification source");
  return sha256Hex(JSON.stringify([job.name, job.createdAt, resolve(dataDir, script)]));
}

function withInbox<T>(dataDir: string, job: NotificationInboxJob, fn: (db: DatabaseSync, inbox: string) => T): T {
  const inbox = inboxKey(dataDir, job);
  return withDb(dataDir, (db) => fn(db, inbox));
}

/** Erases what a routine's source collected; used when its deleted chat is erased for good. */
export function deleteNotificationInbox(dataDir: string, job: NotificationInboxJob): void {
  withInbox(dataDir, job, (db, inbox) => {
    for (const table of ["notification_events", "notification_cases"]) db.prepare(`DELETE FROM ${table} WHERE inbox = ?`).run(inbox);
    db.prepare("DELETE FROM notification_inboxes WHERE id = ?").run(inbox);
  });
}

export function parseNotificationBatch(stdout: string): NotificationBatch {
  if (Buffer.byteLength(stdout, "utf8") > MAX_BATCH_BYTES) {
    throw new Error("Notification script output exceeds 512 KiB");
  }
  if (stdout.trim() === "") return { events: [] };
  try {
    return Batch.parse(JSON.parse(stdout) as unknown);
  } catch {
    throw new Error("Expected a notification batch with an optional cursor and up to 100 events (id, optional group, at, snapshot)");
  }
}

/** What a turn reads: the last eight events, six hundred characters each, the last one whole. */
export function notificationEventPayload(events: readonly NotificationEvent[]): NotificationEvent[] {
  const recent = events.slice(-DISPATCH_EVENT_LIMIT);
  return recent.map((event, index) =>
    index === recent.length - 1
      ? event
      : { ...event, snapshot: event.snapshot.slice(0, DISPATCH_SNAPSHOT_LIMIT) },
  );
}

export async function getNotificationCursor(dataDir: string, job: NotificationInboxJob): Promise<string | undefined> {
  return withInbox(dataDir, job, (db, inbox) => {
    const row = db.prepare("SELECT cursor FROM notification_inboxes WHERE id = ?").get(inbox) as { cursor: string | null } | undefined;
    return row?.cursor ?? undefined;
  });
}

export async function ingestNotificationBatch(dataDir: string, job: NotificationInboxJob, batch: NotificationBatch): Promise<void> {
  if (batch.cursor === undefined && batch.events.length === 0) return;
  withInbox(dataDir, job, (db, inbox) => {
    const cooldownMs = job.notifications?.cooldownMs;
    const maxWaitMs = job.notifications?.maxWaitMs;
    const findEvent = db.prepare("SELECT 1 FROM notification_events WHERE inbox = ? AND id = ?");
    const findCase = db.prepare("SELECT id, opened_at, dispatched FROM notification_cases WHERE inbox = ? AND thread_id = ? AND resolution IS NULL");
    const insertCase = db.prepare("INSERT INTO notification_cases(id, inbox, thread_id, changed_at, opened_at, due_at) VALUES (?, ?, ?, ?, ?, ?)");
    const insertEvent = db.prepare("INSERT INTO notification_events(inbox, id, case_id, at, snapshot) VALUES (?, ?, ?, ?, ?)");
    const advanceCase = db.prepare(`
      UPDATE notification_cases
      SET revision = revision + 1, changed_at = ?, due_at = ?, dispatched = 0
      WHERE id = ?
    `);
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      for (const event of batch.events) {
        if (findEvent.get(inbox, event.id) !== undefined) continue;
        const group = event.group ?? event.id;
        const current = findCase.get(inbox, group) as { id: string; opened_at: number; dispatched: number } | undefined;
        const caseId = current?.id ?? randomUUID();
        // A dispatched case starts a new window: the next event after dispatch opens a fresh
        // cooldown instead of inheriting an expired opened_at that fires immediately.
        const openedAt = current === undefined || current.dispatched === 1 ? now : current.opened_at;
        const dueAt = cooldownMs === undefined
          ? now
          : Math.min(now + cooldownMs, openedAt + (maxWaitMs ?? Number.POSITIVE_INFINITY));
        if (current === undefined) insertCase.run(caseId, inbox, group, now, openedAt, dueAt);
        insertEvent.run(inbox, event.id, caseId, event.at, event.snapshot);
        advanceCase.run(now, dueAt, caseId);
        if (current !== undefined && current.dispatched === 1) {
          db.prepare("UPDATE notification_cases SET opened_at = ? WHERE id = ?").run(openedAt, caseId);
        }
      }
      if (batch.cursor !== undefined) {
        db.prepare(`
          INSERT INTO notification_inboxes(id, cursor) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor
        `).run(inbox, batch.cursor);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

interface CaseRow {
  id: string;
  revision: number;
  thread_id: string;
  opened_at: number;
  due_at: number;
  events: string;
}

const SELECT_CASE = `
  SELECT id, revision, thread_id, opened_at, due_at,
    (SELECT json_group_array(json_object('id', e.id, 'at', e.at, 'snapshot', e.snapshot)
      ORDER BY julianday(e.at), e.rowid)
     FROM notification_events e WHERE e.case_id = c.id) AS events
  FROM notification_cases c
`;

function toNotificationCase(row: CaseRow): NotificationCase {
  return {
    id: row.id,
    revision: row.revision,
    group: row.thread_id,
    openedAt: row.opened_at,
    dueAt: row.due_at,
    events: JSON.parse(row.events) as NotificationEvent[],
  };
}

export async function getNotificationCase(dataDir: string, job: NotificationInboxJob, id: string): Promise<NotificationCase | undefined> {
  return withInbox(dataDir, job, (db, inbox) => {
    const row = db.prepare(`${SELECT_CASE} WHERE inbox = ? AND id = ? AND resolution IS NULL`)
      .get(inbox, id) as CaseRow | undefined;
    return row === undefined ? undefined : toNotificationCase(row);
  });
}

/** The queue the collector dispatches: open, undispatched and past its window. */
export async function listNotificationCases(
  dataDir: string,
  job: NotificationInboxJob,
  limit = 20,
  offset = 0,
): Promise<NotificationCase[]> {
  return withInbox(dataDir, job, (db, inbox) => {
    const rows = db.prepare(`
      ${SELECT_CASE}
      WHERE inbox = ? AND resolution IS NULL AND dispatched = 0 AND due_at <= ? AND next_attempt_at <= ?
      ORDER BY due_at, rowid LIMIT ? OFFSET ?
    `).all(inbox, Date.now(), Date.now(), limit, offset) as unknown as CaseRow[];
    return rows.map(toNotificationCase);
  });
}

export async function markNotificationDispatched(
  dataDir: string,
  job: NotificationInboxJob,
  id: string,
  revision: number,
): Promise<boolean> {
  return withInbox(dataDir, job, (db, inbox) => db.prepare(`
    UPDATE notification_cases SET dispatched = 1
    WHERE inbox = ? AND id = ? AND revision = ? AND resolution IS NULL AND dispatched = 0
  `).run(inbox, id, revision).changes !== 0);
}

/** Open cases already claimed by a turn, for release when no live session owns them. */
export async function listDispatchedNotificationCases(
  dataDir: string,
  job: NotificationInboxJob,
): Promise<Array<{ id: string; revision: number }>> {
  return withInbox(dataDir, job, (db, inbox) => {
    const rows = db.prepare(
      "SELECT id, revision FROM notification_cases WHERE inbox = ? AND resolution IS NULL AND dispatched = 1",
    ).all(inbox) as Array<{ id: string; revision: number }>;
    return rows.map((row) => ({ id: row.id, revision: row.revision }));
  });
}

/** The turn could not start or failed: the case goes back to the queue with a capped backoff. */
export async function releaseNotificationDispatch(
  dataDir: string,
  job: NotificationInboxJob,
  id: string,
  revision: number,
  error?: string,
): Promise<void> {
  await withInbox(dataDir, job, (db, inbox) => {
    const row = db.prepare(`
      SELECT attempts FROM notification_cases
      WHERE inbox = ? AND id = ? AND revision = ? AND resolution IS NULL
    `).get(inbox, id, revision) as { attempts?: number } | undefined;
    if (row === undefined) return;
    const attempts = typeof row.attempts === "number" ? row.attempts : 0;
    const delay = Math.min(30 * 60_000, 30_000 * 2 ** Math.min(attempts, 6));
    db.prepare(`
      UPDATE notification_cases SET dispatched = 0, attempts = attempts + 1,
        next_attempt_at = ?, last_error = ?
      WHERE inbox = ? AND id = ? AND revision = ? AND resolution IS NULL
    `).run(Date.now() + delay, error?.slice(0, 1_000) ?? null, inbox, id, revision);
  });
}
