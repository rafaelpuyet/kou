import { log } from "../../logger.js";
import type { PushChannelContext } from "./context.js";
import { sessionOf } from "./session.js";
import type { PushEvent } from "./queue.js";

/** How long a phone notification waits for a client that is already showing the chat to read it. */
const READ_GRACE_MS = 800;

/** Notifies the phones unless the event is read, on any device, before the grace period ends. */
export function notifyUnread(ctx: PushChannelContext, event: PushEvent, text: string, kind: string, extra: Record<string, unknown> & { sessionId: string }): void {
  const defaultId = sessionOf(ctx, undefined);
  setTimeout(() => {
    try {
      if ((ctx.queue.readState(extra.sessionId, defaultId).through ?? 0) >= event.id) return;
    } catch (err) {
      log.warn(`[push] read state unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    void ctx.notify?.notify(text, event.id, kind, extra);
  }, READ_GRACE_MS).unref();
}

/** Moves a session's shared read mark forward and tells every other client. */
export function markRead(ctx: PushChannelContext, id: string, through: number): number {
  const sessionId = sessionOf(ctx, id);
  const defaultId = sessionOf(ctx, undefined);
  const target = Math.min(through, ctx.queue.cursor());
  const before = ctx.queue.readState(sessionId, defaultId);
  const seen = before.through !== undefined && (before.oldest === undefined || before.oldest.id > target);
  if (seen) return before.unread;
  ctx.queue.push({ kind: "read", sessionId, through: target });
  const { unread } = ctx.queue.readState(sessionId, defaultId);
  // Anything read within the grace period never reached a phone, so there is nothing to withdraw.
  if (before.oldest !== undefined && before.oldest.at <= Date.now() - READ_GRACE_MS) {
    void ctx.notify?.notify("Read", ctx.queue.cursor(), "read", { sessionId, through: target });
  }
  return unread;
}

/** Writing in a chat means having read it, once a client that keeps read marks has used it. */
export function readByWriting(ctx: PushChannelContext, event: PushEvent): void {
  const sessionId = sessionOf(ctx, event.sessionId);
  if (ctx.queue.readState(sessionId, sessionOf(ctx, undefined)).through !== undefined) markRead(ctx, sessionId, event.id);
}
