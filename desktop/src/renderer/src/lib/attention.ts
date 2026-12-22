import { toEpoch } from "../api/models";
import type { InstanceChat } from "../store/chat";

export type PendingActionKind = "approval" | "question" | "handoff";

/** Cards in the thread that wait for the person before the turn can continue. */
export function pendingActionKinds(chat: InstanceChat, now = Date.now()): PendingActionKind[] {
  const kinds: PendingActionKind[] = [];
  for (const approval of chat.approvals) {
    if (approval.resolvedSide != null || approval.expired) continue;
    const deadline = toEpoch(approval.event.expiresAt);
    if (deadline > 0 && deadline <= now) continue;
    kinds.push("approval");
  }
  for (const item of chat.items) {
    if (item.kind === "question") {
      const question = item.question;
      if (question.result === null && (question.expiresAt === null || question.expiresAt > now)) {
        kinds.push("question");
      }
    } else if (item.kind === "handoff" && !item.handoff.closed) {
      kinds.push("handoff");
    }
  }
  return kinds;
}

export function pendingActionCount(chat: InstanceChat, now = Date.now()): number {
  return pendingActionKinds(chat, now).length;
}
