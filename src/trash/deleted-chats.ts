// Deleted chats stay recoverable for a week. Removing or adding the row in `sessions` is the single
// commit point of a delete or a restore; every other step can be repeated, and the next start or
// hourly pass finishes whatever a crash left halfway.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { withPathLock } from "../atomic.js";
import { log } from "../logger.js";
import { deleteNotificationInbox } from "../routine/notification-inbox.js";
import { restoreRoutines, routineJobsFile, takeRoutines, type SavedRoutine } from "../routine/store.js";
import { SessionError, defaultSessionId, deleteSession, getSession } from "../session/sessions.js";
import type { DeleteSessionResult, SessionInfo } from "../session/sessions.js";
import { restoreTodoItems, takeTodoItems, todoItemsFile, type TodoItem } from "../tools/todo/todo-store.js";
import {
  archiveFile, chatDir, claimDefaultEvents, hasLiveEvents, markArchive, readInfo, readItems, returnChat, returnEvents,
  saveItems, takeEvents, trashDir, writeArchive, type ArchiveInfo,
} from "./archive.js";
import { returnFiles, takeFiles } from "./files.js";

const KEEP_MS = 7 * 86_400_000;
const PASS_MS = 3_600_000;

export interface DeletedChat {
  id: string;
  name: string;
  deletedAt: string;
  purgeAt: string;
}

const exclusive = <T>(dataDir: string, fn: () => Promise<T>): Promise<T> => withPathLock(trashDir(dataDir), fn);

function entries(dataDir: string): string[] {
  return existsSync(trashDir(dataDir)) ? readdirSync(trashDir(dataDir)) : [];
}

function remove(dataDir: string, id: string): void {
  rmSync(chatDir(dataDir, id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** A chat that is really in the trash; `id` comes from a request, so it must match an entry. */
function find(dataDir: string, id: string): ArchiveInfo {
  if (entries(dataDir).includes(id) && existsSync(archiveFile(dataDir, id)) && getSession(dataDir, id) === undefined) {
    return readInfo(dataDir, id);
  }
  throw new SessionError("not_found", `Deleted session not found: ${id}`);
}

async function finishDelete(dataDir: string, id: string): Promise<void> {
  takeEvents(dataDir, id);
  await takeRoutines(dataDir, id, (items) => saveItems(dataDir, id, "routine",
    items.map((item) => ({ id: item.record.name ?? "", body: item }))));
  await takeTodoItems(dataDir, id, (items) => saveItems(dataDir, id, "todo", items.map((item) => ({ id: item.id, body: item }))));
  takeFiles(dataDir, id, [routineJobsFile(dataDir), todoItemsFile(dataDir)]);
  markArchive(dataDir, id, "settled");
}

async function finishRestore(dataDir: string, id: string, profileExists: (profile: string) => boolean): Promise<void> {
  returnChat(dataDir, id, profileExists);
  returnFiles(dataDir, id);
  returnEvents(dataDir, id);
  await restoreRoutines(dataDir, readItems<SavedRoutine>(dataDir, id, "routine"));
  await restoreTodoItems(dataDir, readItems<TodoItem>(dataDir, id, "todo"));
  remove(dataDir, id);
}

function purge(dataDir: string, id: string): void {
  for (const { record } of readItems<SavedRoutine>(dataDir, id, "routine")) {
    if (record.notifications?.scriptPath !== undefined) deleteNotificationInbox(dataDir, { ...record, name: record.name ?? "" });
  }
  remove(dataDir, id);
}

/** What fails after the commit point is retried by the next pass instead of failing the request. */
async function settle(action: string, id: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.error(`[trash] ${action} of ${id} is incomplete and will be retried`, error);
  }
}

export function deleteChat(dataDir: string, id: string, stop?: (id: string) => Promise<void>): Promise<DeleteSessionResult> {
  return exclusive(dataDir, async () => {
    if (existsSync(archiveFile(dataDir, id)) && getSession(dataDir, id) !== undefined && readInfo(dataDir, id).restoring) {
      await finishRestore(dataDir, id, () => true);
    }
    const isDefault = defaultSessionId(dataDir) === id;
    const result = deleteSession(dataDir, id, (db) => {
      if (isDefault) claimDefaultEvents(dataDir, id);
      writeArchive(db, dataDir, id, Date.now());
    });
    await stop?.(id);
    await settle("delete", id, () => finishDelete(dataDir, id));
    return result;
  });
}

export function listDeletedChats(dataDir: string): DeletedChat[] {
  return entries(dataDir)
    .flatMap((id) => {
      try {
        return [find(dataDir, id)];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .map(({ id, name, deletedAt }) => ({
      id, name, deletedAt: new Date(deletedAt).toISOString(), purgeAt: new Date(deletedAt + KEEP_MS).toISOString(),
    }));
}

export function restoreChat(
  dataDir: string,
  id: string,
  profileExists: (profile: string) => boolean = () => true,
): Promise<SessionInfo> {
  return exclusive(dataDir, async () => {
    find(dataDir, id);
    markArchive(dataDir, id, "restoring");
    await settle("restore", id, () => finishRestore(dataDir, id, profileExists));
    const session = getSession(dataDir, id);
    if (session === undefined) throw new Error(`Session ${id} could not be restored`);
    return session;
  });
}

export function purgeChat(dataDir: string, id: string): Promise<void> {
  return exclusive(dataDir, async () => {
    find(dataDir, id);
    purge(dataDir, id);
  });
}

/** Finishes interrupted deletes and restores, and erases what has been in the trash for a week. */
export function sweepTrash(dataDir: string, now = Date.now()): Promise<void> {
  return exclusive(dataDir, async () => {
    for (const id of entries(dataDir)) {
      await settle("cleanup", id, async () => {
        if (!existsSync(archiveFile(dataDir, id))) return remove(dataDir, id);
        const info = readInfo(dataDir, id);
        if (info.restoring) return finishRestore(dataDir, id, () => true);
        // The delete never reached its commit point: the live chat is the complete one.
        if (getSession(dataDir, id) !== undefined) return remove(dataDir, id);
        if (!info.settled || hasLiveEvents(dataDir, id)) await finishDelete(dataDir, id);
        if (info.deletedAt + KEEP_MS <= now) purge(dataDir, id);
      });
    }
  });
}

export async function startTrash(dataDir: string): Promise<void> {
  await sweepTrash(dataDir);
  setInterval(() => void sweepTrash(dataDir), PASS_MS).unref();
}
