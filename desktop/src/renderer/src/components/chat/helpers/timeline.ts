import { messageDisplayText } from "./media";
import { dayKey } from "../../../lib/format";
import { localizedError } from "../../../lib/serverText";
import type { AssistantMessageItem, InstanceChat, TimelineItem, UserMessageItem } from "../../../store/chat";

export type BubbleSide = "own" | "other";

export interface TimelineDayRow {
  type: "day";
  key: string;
  at: number;
}

export interface TimelineItemRow {
  type: "item";
  key: string;
  item: TimelineItem;
  joinedTop: boolean;
  joinedBottom: boolean;
}

export type TimelineRow = TimelineDayRow | TimelineItemRow;

export interface ReplyTarget {
  id: number;
  author: "user" | "other";
  preview: string;
}

/** Short plain-text preview of a timeline item, used in reply quotes and the composer chip. */

/** Short plain-text preview of a timeline item, used in reply quotes and the composer chip. */
export function replyPreview(item: TimelineItem): string {
  switch (item.kind) {
    case "user":
    case "assistant": {
      const text = (item.kind === "user" ? messageDisplayText(item.text) : item.text).trim();
      if (text) return text;
      if (item.kind === "user" && item.todo) return item.todo.title;
      return item.attachments[0]?.name ?? "";
    }
    case "question":
      return item.question.text;
    case "view":
      return item.view.title;
    case "call":
      return item.originTitle || "";
    case "handoff":
      return item.handoff.message;
    case "error":
      return localizedError(item.error);
    default:
      return "";
  }
}

export function bubbleSide(item: TimelineItem): BubbleSide | null {
  if (item.kind === "user") return "own";
  if (item.kind === "assistant" && !item.notice) return "other";
  return null;
}

/** The person's messages written during a call are answered when it ends. */
export function waitsForCall(chat: InstanceChat, item: TimelineItem): boolean {
  return (
    chat.liveCall !== null &&
    item.kind === "user" &&
    (item.key.startsWith("local-") || (chat.liveCallFrom > 0 && item.id > chat.liveCallFrom))
  );
}

/** A finished call goes before what was sent during it, as it began earlier. */
function callsFirst(items: TimelineItem[]): TimelineItem[] {
  const ordered: TimelineItem[] = [];
  for (const item of items) {
    const first = item.kind === "call" && item.callId ? ordered.findIndex((sent) => sent.callId === item.callId) : -1;
    if (first < 0) ordered.push(item);
    else ordered.splice(first, 0, item);
  }
  return ordered;
}

/** A failure of the model is news until the conversation goes on: only the last one is left, and only at the end. */
export function currentItems(items: TimelineItem[]): TimelineItem[] {
  const isOutage = (item: TimelineItem) => item.kind === "assistant" && item.failure?.job === "";
  // What a routine or a script reports is not a sign that the model answers again.
  const isReport = (item: TimelineItem) =>
    (item.kind === "assistant" && item.notice) || (item.kind === "tool" && item.outcome !== undefined);
  const wentOn = items.findLastIndex((item) => item.kind !== "error" && !isReport(item));
  const pending = items.slice(wentOn + 1);
  const last = pending.findLast((item) => item.kind === "error") ?? pending.findLast(isOutage);
  return items.filter((item) => item === last || (item.kind !== "error" && !isOutage(item)));
}

export function buildTimelineRows(items: TimelineItem[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let lastDay: string | null = null;
  for (const item of callsFirst(items)) {
    if (item.at > 0) {
      const key = dayKey(item.at);
      if (key !== lastDay) {
        lastDay = key;
        rows.push({ type: "day", key: `day-${key}`, at: item.at });
      }
    }
    rows.push({ type: "item", key: item.key, item, joinedTop: false, joinedBottom: false });
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.type !== "item") continue;
    const side = bubbleSide(row.item);
    if (!side) continue;
    const prev = rows[index - 1];
    const next = rows[index + 1];
    const sameDay = (other: TimelineRow | undefined) =>
      Boolean(
        other &&
          other.type === "item" &&
          other.item.at > 0 &&
          row.item.at > 0 &&
          dayKey(other.item.at) === dayKey(row.item.at),
      );
    row.joinedTop =
      Boolean(prev && prev.type === "item" && bubbleSide(prev.item) === side) && sameDay(prev);
    row.joinedBottom =
      Boolean(next && next.type === "item" && bubbleSide(next.item) === side) && sameDay(next);
  }
  return rows;
}

export function isSelectableItem(item: TimelineItem): boolean {
  return item.kind === "user" || (item.kind === "assistant" && !item.notice);
}

export function isPlainMessage(text: string): boolean {
  return !/[*_`#[\]|•·]|(^|\n)\s*([-+>]|\d+\.)\s/.test(text);
}

export function isRichText(text: string): boolean {
  return (
    /(^|\n)\s*```/.test(text) ||
    /(^|\n)\s*\|.+\|/.test(text) ||
    /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s)/.test(text)
  );
}

export function reactionOf(item: UserMessageItem | AssistantMessageItem): string | null {
  const value = (item as { reaction?: string | null }).reaction;
  return typeof value === "string" && value ? value : null;
}
