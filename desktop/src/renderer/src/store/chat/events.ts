import { mediaOf, parseAgentError, parseQuestion, parseView, toEpoch } from "../../api/models";
import type { CallInvitation, PushEvent, QuestionResult } from "../../api/models";
import { resolveLocale, translate, type MessageKey } from "../../i18n";
import { approvalText, localizedError, noticeText } from "../../lib/serverText";
import { activityKey, isSilentToolProgress, toolDisplayName } from "../../lib/tools";
import { useAppStore } from "../app";
import { matchOptimisticUser, upsertItem } from "./history";
import { eventKey, isRoutineNotice, noticeFailure, noticeUse, paymentState } from "./types";
import type { ApprovalItem, InstanceChat, UserMessageItem } from "./types";

function currentTranslate(key: MessageKey): string {
  const state = useAppStore.getState();
  const system = state.info?.locale ?? (typeof navigator !== "undefined" ? navigator.language : "en");
  return translate(resolveLocale(state.prefs.language, system), key);
}

export function viewTitleFallback(): string {
  return currentTranslate("chat.viewCardTitle");
}

export type NotifyEffectKind =
  | "message"
  | "notice"
  | "error"
  | "call"
  | "handoff"
  | "approval"
  | "question"
  | "view";

export interface EventEffects {
  incomingCall?: CallInvitation | null;
  notify?: { kind: NotifyEffectKind; text: string; action?: boolean };
  messageId?: number;
}

export function applyServerEvent(
  chat: InstanceChat,
  event: PushEvent,
): { chat: InstanceChat; effects: EventEffects } {
  const effects: EventEffects = {};
  let items = chat.items;
  let approvals = chat.approvals;
  let working = chat.working;
  let activity = chat.activity;
  let incomingCall = chat.incomingCall;
  let { liveCall, liveCallFrom } = chat;
  let subagents = chat.subagents;
  const at = event.at || Date.now();

  switch (event.kind) {
    case "user": {
      const matched = matchOptimisticUser(items, event);
      const serverItem: UserMessageItem = {
        kind: "user",
        key: eventKey(event.id),
        id: event.id,
        text: event.text,
        at,
        attachments: mediaOf(event),
        replyTo: event.replyTo ?? matched?.replyTo ?? null,
        todo: event.todo ?? matched?.todo ?? null,
        uploadId: event.uploadId || matched?.uploadId,
      };
      if (matched) {
        items = items.filter((item) => item.key !== matched.key);
      }
      items = upsertItem(items, serverItem);
      break;
    }
    case "message":
    case "notice": {
      const text =
        event.kind === "notice"
          ? noticeText(event.noticeCode, event.noticeParams, event.text)
          : event.text;
      items = upsertItem(items, {
        kind: "assistant",
        key: eventKey(event.id),
        id: event.id,
        text,
        at,
        attachments: mediaOf(event),
        replyTo: event.replyTo,
        notice: event.kind === "notice" && !isRoutineNotice(event.kind, event.text, event.noticeCode),
        ...noticeFailure(event.noticeCode, event.noticeParams),
        ...noticeUse(event.noticeCode, event.noticeParams),
      });
      effects.messageId = event.id;
      if (event.noticeCode !== "routine.retry" && event.noticeCode !== "routine.exhausted") {
        effects.notify = { kind: event.kind, text };
      }
      break;
    }
    case "progress": {
      if (isSilentToolProgress(event.tool)) break;
      activity = currentTranslate("chat.statusTool");
      items = upsertItem(items, {
        kind: "tool",
        key: eventKey(event.id),
        id: event.id,
        tool: event.tool,
        detail: event.detail,
        ...(event.outcome ? { outcome: event.outcome } : {}),
        at,
      });
      break;
    }
    case "subagents": {
      subagents = event.subagentsItems;
      break;
    }
    case "turn-status": {
      if (event.state === "started" || event.state === "running") {
        working = true;
        activity = currentTranslate(activityKey(event.phase, event.detail));
      } else if (event.state === "done" || event.state === "failed") {
        working = false;
        activity = null;
      }
      break;
    }
    case "error": {
      working = false;
      activity = null;
      const error = event.error ?? parseAgentError(event);
      items = upsertItem(items, {
        kind: "error",
        key: eventKey(event.id),
        id: event.id,
        error,
        at,
        sourceMessage: event.sourceMessage || undefined,
        ...(event.userMessageId !== null ? { userMessageId: event.userMessageId } : {}),
      });
      if (!error.profileFailure) effects.notify = { kind: "error", text: localizedError(error) };
      break;
    }
    case "retry": {
      if (event.errorId !== null) {
        const errorId = event.errorId;
        items = items.filter((item) => !(item.kind === "error" && item.id <= errorId));
      }
      break;
    }
    case "question": {
      const question = event.question ?? parseQuestion(event);
      const existing = items.some((item) => item.key === eventKey(event.id));
      items = upsertItem(items, {
        kind: "question",
        key: eventKey(event.id),
        id: event.id,
        at,
        question,
      });
      const waiting =
        question.result === null &&
        (question.expiresAt === null || question.expiresAt > Date.now());
      if (!existing && waiting) {
        effects.notify = { kind: "question", action: true, text: question.text };
      }
      break;
    }
    case "question-done": {
      const result: QuestionResult = event.questionResult ?? { state: "interrupted", answer: null };
      items = items.map((item) => {
        if (item.kind === "question" && item.id === event.id) {
          return { ...item, question: { ...item.question, result } };
        }
        return item;
      });
      break;
    }
    case "approval": {
      const existing = approvals.find((approval) => approval.key === event.requestId);
      const item: ApprovalItem = {
        key: event.requestId,
        requestId: event.requestId,
        event,
        resolvedSide: existing?.resolvedSide ?? null,
        expired: existing?.expired,
        resolving: existing?.resolving,
        error: existing?.error,
        errorCode: existing?.errorCode,
        retryAfterSeconds: existing?.retryAfterSeconds,
        lockoutUntil: existing?.lockoutUntil,
      };
      approvals = existing
        ? approvals.map((approval) => (approval.key === item.key ? item : approval))
        : [...approvals, item];
      if (!existing) {
        const fallback = event.text || event.reason || toolDisplayName(event.tool, currentTranslate);
        effects.notify = {
          kind: "approval",
          action: true,
          text: approvalText(event, fallback),
        };
      }
      break;
    }
    case "approval-design": {
      approvals = approvals.map((approval) =>
        approval.requestId === event.requestId
          ? { ...approval, event: { ...approval.event, designing: false, card: event.card } }
          : approval,
      );
      break;
    }
    case "approval-done": {
      approvals = approvals.map((approval) =>
        approval.requestId === event.requestId
          ? { ...approval, resolvedSide: event.side, resolving: false }
          : approval,
      );
      break;
    }
    case "view": {
      const view = event.view ?? parseView(event);
      items = upsertItem(items, {
        kind: "view",
        key: eventKey(event.id),
        id: event.id,
        at,
        view,
      });
      effects.notify = { kind: "view", text: view.title.trim() || viewTitleFallback() };
      break;
    }
    case "call-live": {
      liveCall = event.callId;
      liveCallFrom = event.id;
      break;
    }
    case "call": {
      if (liveCall === event.callId) liveCall = null;
      items = upsertItem(items, {
        kind: "call",
        key: eventKey(event.id),
        id: event.id,
        at,
        durationSeconds: event.durationSeconds,
        startedAt: event.startedAt,
        turns: event.turns,
        items: event.callItems,
        callId: event.callId,
        audio: event.callAudio,
        ending: event.callEnding,
        originKind: event.originKind,
        originTitle: event.originTitle,
      });
      break;
    }
    case "call-request": {
      if (event.callInvitation) {
        incomingCall = event.callInvitation;
        effects.incomingCall = event.callInvitation;
        effects.notify = {
          kind: "call",
          action: true,
          text: event.callInvitation.reason || currentTranslate("call.incomingDefault"),
        };
      }
      break;
    }
    case "call-request-done": {
      if (incomingCall && incomingCall.id === event.callId) {
        incomingCall = null;
        effects.incomingCall = null;
      }
      break;
    }
    case "handoff": {
      const existing = items.some((item) => item.key === eventKey(event.id));
      items = upsertItem(items, {
        kind: "handoff",
        key: eventKey(event.id),
        id: event.id,
        at,
        handoff: {
          id: event.handoffId,
          message: event.message || event.text,
          expiresAt: toEpoch(event.expiresAt) || at + 5 * 60_000,
          closed: false,
          status: null,
        },
      });
      if (!existing) {
        effects.notify = { kind: "handoff", action: true, text: event.message || event.text };
      }
      break;
    }
    case "handoff-done": {
      const status = event.handoffStatus ?? "expired";
      items = items.map((item) =>
        item.kind === "handoff" && item.handoff.id === event.handoffId
          ? { ...item, handoff: { ...item.handoff, closed: true, status } }
          : item,
      );
      break;
    }
    case "payment": {
      items = items.map((item) => item.kind === "assistant" && item.use && item.id === event.noticeId
        ? { ...item, use: { ...item.use, payment: paymentState(event.result, event.reason) } }
        : item);
      break;
    }
    case "reaction": {
      if (event.messageId !== null && event.emoji) {
        const messageId = event.messageId;
        const emoji = event.emoji;
        items = items.map((item) => {
          if ((item.kind === "user" || item.kind === "assistant") && item.id === messageId) {
            return { ...item, reaction: emoji };
          }
          return item;
        });
      }
      break;
    }
    default:
      break;
  }
  if (event.callId) {
    items = items.map((item) => (item.key === eventKey(event.id) ? { ...item, callId: event.callId } : item));
  }

  return {
    chat: { ...chat, items, approvals, working, activity, incomingCall, liveCall, liveCallFrom, subagents },
    effects,
  };
}
export function applyServerEvents(
  chat: InstanceChat,
  events: PushEvent[],
): { chat: InstanceChat; effects: EventEffects[] } {
  let next = chat;
  const effects: EventEffects[] = [];
  for (const event of events) {
    const applied = applyServerEvent(next, event);
    next = applied.chat;
    effects.push(applied.effects);
  }
  return { chat: next, effects };
}
