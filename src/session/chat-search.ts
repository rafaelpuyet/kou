import { existsSync } from "node:fs";
import { EventStore, eventFile } from "../gateway/push/event-store.js";
import { join } from "node:path";
import { readConversation, readUserAttachment } from "./conversation.js";
import { defaultSessionId } from "./sessions.js";
import type { PushEvent } from "../gateway/push/queue.js";

export interface ChatSearchInput {
  id?: number;
  keyword?: string;
  from?: string;
  to?: string;
  limit?: number;
  /** Chat session whose events are searched; omitted falls back to the profile's default session. */
  sessionId?: string;
}

export async function searchChat(dataDir: string, input: ChatSearchInput): Promise<Array<{ kind: string; at: string; [key: string]: unknown }>> {
  const from = input.from === undefined ? -Infinity : Date.parse(input.from);
  const to = input.to === undefined ? Infinity : Date.parse(input.to);
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw new Error("Invalid date range: use ISO 8601 dates with a timezone");
  const defaultId = defaultSessionId(dataDir);
  const sessionId = input.sessionId ?? defaultId;
  const file = join(dataDir, "push", "queue.json");
  const rowOf = (event: PushEvent): { kind: string; at: string | number; [key: string]: unknown } | undefined => {
    if (event.kind === "user") {
      const attachment = event.attachment === undefined ? readUserAttachment(event.text) : undefined;
      return { ...event, ...(attachment ?? {}) };
    }
    if (event.kind === "message") return { ...event };
    if (
      event.kind === "notice" ||
      event.kind === "call" ||
      event.kind === "question" ||
      event.kind === "view" ||
      event.kind === "error"
    ) {
      return event;
    }
    if (event.kind === "approval") {
      const { details: _details, ...row } = event;
      return row;
    }
    return undefined;
  };
  const keyword = input.keyword?.trim().toLocaleLowerCase();
  type Row = { kind: string; at: string | number; [key: string]: unknown };
  const matches = (row: Row) => {
    const at = typeof row.at === "number" ? row.at : Date.parse(row.at);
    const searchable = [
      "text" in row ? row.text : "",
      "question" in row ? row.question : "",
      "options" in row ? row.options : "",
      "title" in row ? row.title : "",
      "message" in row ? row.message : "",
      "todo" in row ? row.todo : "",
      "attachment" in row ? row.attachment : "",
      "attachments" in row ? row.attachments : "",
      "media" in row ? row.media : "",
      "turns" in row ? row.turns : "",
    ];
    return at >= from && at <= to && (!keyword || JSON.stringify(searchable).toLocaleLowerCase().includes(keyword));
  };
  const limit = input.limit ?? 20;
  let rows: Row[] = [];
  if (existsSync(eventFile(file)) || existsSync(file)) {
    rows = new EventStore(file).search(sessionId, defaultId, input.id, limit, event => {
      const row = rowOf(event);
      return row && (input.id !== undefined || matches(row)) ? row : undefined;
    });
  } else if (input.id === undefined) {
    for (const entry of readConversation(dataDir,sessionId,Number.MAX_SAFE_INTEGER)) {
      if (entry.kind === "progress") continue;
      const row = { kind: entry.kind, at: entry.at, text: entry.text };
      if (matches(row)) rows.push(row);
    }
  }
  return rows.slice(-limit).map(row => ({ ...row, at: new Date(row.at).toISOString() }));
}
