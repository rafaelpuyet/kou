import { mediaOf, parseHandoffInfo, parseQuestion, parseView } from "../../api/models";
import type { HistoryMessage, PushEvent } from "../../api/models";
import { localizedError, noticeText } from "../../lib/serverText";
import { isSilentToolProgress } from "../../lib/tools";
import { eventKey, isRoutineNotice, noticeFailure, noticeUse } from "./types";
import type { TimelineItem, UserMessageItem } from "./types";

export function historyItem(message: HistoryMessage): TimelineItem | null {
  const item = timelineItem(message);
  return item && message.callId ? { ...item, callId: message.callId } : item;
}

function timelineItem(message: HistoryMessage): TimelineItem | null {
  const key = eventKey(message.id);
  const at = Date.parse(message.at) || 0;
  switch (message.kind) {
    case "user":
      return {
        kind: "user",
        key,
        id: message.id,
        text: message.text,
        at,
        attachments: mediaOf(message),
        replyTo: message.replyTo,
        todo: message.todo,
        uploadId: message.uploadId || undefined,
      };
    case "progress":
      // These tools already have their own card; an extra tool row would duplicate it.
      if (isSilentToolProgress(message.tool)) return null;
      return {
        kind: "tool",
        key,
        id: message.id,
        tool: message.tool,
        detail: message.detail,
        ...(message.outcome ? { outcome: message.outcome } : {}),
        at,
      };
    case "error":
      return {
        kind: "error",
        key,
        id: message.id,
        error: message.error ?? { code: "unknown", message: message.text, retryable: false, actions: [] },
        at,
        ...(message.userMessageId !== null ? { userMessageId: message.userMessageId } : {}),
      };
    case "question":
      return {
        kind: "question",
        key,
        id: message.id,
        at,
        question: message.question ?? parseQuestion({ id: message.id, question: message.text }),
      };
    case "view":
      return {
        kind: "view",
        key,
        id: message.id,
        at,
        view: message.view ?? parseView({ title: message.text }),
      };
    case "call":
      return {
        kind: "call",
        key,
        id: message.id,
        at,
        durationSeconds: message.durationSeconds,
        startedAt: message.startedAt,
        turns: message.turns,
        items: message.callItems,
        callId: message.callId,
        audio: message.callAudio,
        ending: message.callEnding,
        originKind: message.originKind,
        originTitle: message.originTitle,
      };
    case "handoff": {
      const handoff = message.handoff ?? parseHandoffInfo(message);
      if (!handoff) return null;
      return { kind: "handoff", key, id: message.id, at, handoff };
    }
    case "turn-status":
      return null;
    default: {
      if (message.role === "user") {
        return {
          kind: "user",
          key,
          id: message.id,
          text: message.text,
          at,
          attachments: mediaOf(message),
          replyTo: message.replyTo,
          todo: message.todo,
          uploadId: message.uploadId || undefined,
        };
      }
      if (message.role === "tool") {
        return {
          kind: "tool",
          key,
          id: message.id,
          tool: message.tool,
          detail: message.detail,
          at,
        };
      }
      const notice = message.kind === "notice";
      return {
        kind: "assistant",
        key,
        id: message.id,
        text: notice ? noticeText(message.noticeCode, message.noticeParams, message.text) : message.text,
        at,
        attachments: mediaOf(message),
        reaction: message.reaction,
        replyTo: message.replyTo,
        notice: notice && !isRoutineNotice(message.kind, message.text, message.noticeCode),
        ...noticeFailure(message.noticeCode, message.noticeParams),
        ...noticeUse(message.noticeCode, message.noticeParams),
      };
    }
  }
}

export function sortItems(items: TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => {
    const aLocal = a.key.startsWith("local-");
    const bLocal = b.key.startsWith("local-");
    if (aLocal !== bLocal) return aLocal ? 1 : -1;
    if (aLocal && bLocal) {
      return a.at - b.at || a.key.localeCompare(b.key);
    }
    return a.id - b.id;
  });
}

export function upsertItem(items: TimelineItem[], item: TimelineItem): TimelineItem[] {
  const index = items.findIndex((existing) => existing.key === item.key);
  if (index >= 0) {
    const copy = [...items];
    copy[index] = item;
    return copy;
  }
  return sortItems([...items, item]);
}

export function matchOptimisticUser(
  items: TimelineItem[],
  event: PushEvent,
): UserMessageItem | null {
  const candidates = items.filter(
    (item): item is UserMessageItem =>
      item.kind === "user" && item.key.startsWith("local-") && item.id === 0,
  );
  if (event.uploadId) {
    const byUpload = candidates.find((item) => item.uploadId === event.uploadId);
    if (byUpload) return byUpload;
  }
  const text = event.text.trim();
  return (
    candidates.find((item) => {
      if (item.state === "failed") return false;
      const localText = item.text.trim();
      if (localText === text) return true;
      if (item.localUpload) {
        // Server text for an upload looks like "[file <path> (<mime>)] <caption>".
        if (text.startsWith("[file ") && text.endsWith(localText ? `] ${localText}` : "]")) {
          return true;
        }
        if (text.startsWith("[file ") && localText === "") return true;
        if (text.includes(item.localUpload.name) && localText !== "" && text.endsWith(localText)) {
          return true;
        }
      }
      return false;
    }) ?? null
  );
}
export function messageText(item: TimelineItem): string {
  switch (item.kind) {
    case "user":
    case "assistant":
      return item.text;
    case "error":
      return localizedError(item.error);
    case "question":
      return item.question.text;
    case "call":
      return item.turns.map((turn) => turn.text).join("\n");
    case "view":
      return item.view.title;
    case "handoff":
      return item.handoff.message;
    default:
      return "";
  }
}
