import type { PushChannelContext } from "./context.js";
import type { PushEvent } from "./queue.js";
import { isRetiredDraftApproval } from "./events.js";
import { inSession, sessionOf } from "./session.js";

export function findRetryTarget(ctx: PushChannelContext, userMessageId?: number, sessionId = sessionOf(ctx, undefined)): Extract<PushEvent, { kind: "user" }> | undefined {
  const defaultId = sessionOf(ctx, undefined);
  if (userMessageId !== undefined) {
    const event = ctx.queue.event(userMessageId);
    if (
      event?.kind !== "user" ||
      isRetiredDraftApproval(event) ||
      !inSession(ctx, event, sessionId, defaultId)
    ) {
      return undefined;
    }
    return event;
  }
  let before = Number.MAX_SAFE_INTEGER;
  while (true) {
    const events = ctx.queue.retryEvents(sessionId, defaultId, 0, before, "user");
    if (!events.length) return undefined;
    for (const event of events) {
      if (event.kind === "user" && !isRetiredDraftApproval(event)) return event;
      before = event.id;
    }
  }
}

export function supersededErrorFor(ctx: PushChannelContext, target: Extract<PushEvent, { kind: "user" }>, sessionId: string): number | undefined {
  const defaultId = sessionOf(ctx, undefined);
  const next = ctx.queue.retryEvents(sessionId, defaultId, target.id, Number.MAX_SAFE_INTEGER, "user", true)[0];
  let before = Number.MAX_SAFE_INTEGER;
  while (true) {
    const errors = ctx.queue.retryEvents(sessionId, defaultId, target.id, before, "error");
    if (!errors.length) return undefined;
    for (const event of errors) {
      if (event.kind === "error" && (event.userMessageId === target.id ||
          (event.userMessageId === undefined && (!next || event.id < next.id)))) return event.id;
      before = event.id;
    }
  }
}

export function retryErrorFor(ctx: PushChannelContext, target: Extract<PushEvent, { kind: "user" }>, sessionId: string, requestedErrorId?: number): number | undefined {
  if (requestedErrorId !== undefined) {
    const candidate = ctx.queue.event(requestedErrorId);
    const defaultId = sessionOf(ctx, undefined);
    if (
      candidate?.kind === "error" &&
      inSession(ctx, candidate, sessionId, defaultId) &&
      candidate.id > target.id
    ) {
      const nextUser = ctx.queue.retryEvents(sessionId, defaultId, target.id, Number.MAX_SAFE_INTEGER, "user", true)[0];
      const owned = candidate.userMessageId === target.id;
      const inferred =
        candidate.userMessageId === undefined &&
        (nextUser === undefined || candidate.id < nextUser.id);
      if (owned || inferred) return candidate.id;
    }
  }
  return supersededErrorFor(ctx, target, sessionId);
}
