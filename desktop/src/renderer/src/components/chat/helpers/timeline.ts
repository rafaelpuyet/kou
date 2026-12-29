import { messageDisplayText } from "./media";
import { dayKey } from "../../../lib/format";
import { localizedError } from "../../../lib/serverText";
import type { ApprovalItem, AssistantMessageItem, InstanceChat, TimelineItem, UserMessageItem } from "../../../store/chat";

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

/** Where what arrived while the person was away begins. It says the day too. */
export interface TimelineNewRow {
  type: "new";
  key: string;
  at: number;
}

export interface TimelineApprovalRow {
  type: "approval";
  key: string;
  approval: ApprovalItem;
}

export type TimelineRow = TimelineDayRow | TimelineNewRow | TimelineApprovalRow | TimelineItemRow;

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

const ARRIVES = new Set<TimelineItem["kind"]>(["assistant", "view", "call", "question", "handoff"]);

/** The first of the last `count` things that arrived, or null when the person already wrote after them. */
export function firstNewKey(items: TimelineItem[], count: number): string | null {
  let first: string | null = null;
  let left = count;
  for (const item of items.toReversed()) {
    if (left === 0 || item.kind === "user") break;
    if (!ARRIVES.has(item.kind) || (item.kind === "assistant" && (item.notice || item.failure))) continue;
    first = item.key;
    left -= 1;
  }
  return first;
}

/** Once a saved account or card was used, its record takes the place of the request. */
export function openApprovals({ approvals, items }: Pick<InstanceChat, "approvals" | "items">): ApprovalItem[] {
  return approvals.filter(({ event, resolvedSide }) =>
    !(event.vault && resolvedSide === "once" && items.some((item) => item.kind === "assistant" && item.use && item.id > event.id)));
}

export function buildTimelineRows(items: TimelineItem[], newKey: string | null = null, approvals: ApprovalItem[] = []): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let lastDay: string | null = null;
  const waiting = approvals.toSorted((a, b) => a.event.id - b.event.id);
  const place = (approval: ApprovalItem) => rows.push({ type: "approval", key: `approval-${approval.key}`, approval });
  for (const item of callsFirst(items)) {
    // What this device has not sent yet has no place of its own.
    while (waiting[0] && (item.id <= 0 || waiting[0].event.id < item.id)) place(waiting.shift() as ApprovalItem);
    const day: string | null = item.at > 0 ? dayKey(item.at) : lastDay;
    if (item.key === newKey) rows.push({ type: "new", key: "new", at: item.at });
    else if (day !== lastDay) rows.push({ type: "day", key: `day-${day}`, at: item.at });
    lastDay = day;
    rows.push({ type: "item", key: item.key, item, joinedTop: false, joinedBottom: false });
  }
  waiting.forEach(place);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.type !== "item") continue;
    const side = bubbleSide(row.item);
    if (!side) continue;
    const prev = rows[index - 1];
    const next = rows[index + 1];
    row.joinedTop = prev?.type === "item" && bubbleSide(prev.item) === side;
    row.joinedBottom = next?.type === "item" && bubbleSide(next.item) === side;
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
