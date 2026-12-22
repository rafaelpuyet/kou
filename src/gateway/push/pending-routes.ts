import type { IncomingMessage, ServerResponse } from "node:http";
import type { PushChannelContext } from "./context.js";
import { authorize } from "./auth.js";
import { phoneEvent } from "./events.js";
import { json } from "./http.js";

export async function pending(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<void> {
  if (!authorize(ctx, req)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  const since = Number(query.get("since") ?? "0");
  const wait = Math.min(Math.max(Number(query.get("wait") ?? "0"), 0), 30_000);
  const closed = new AbortController();
  res.on("close", () => closed.abort());
  const from = Number.isFinite(since) ? since : 0;
  const clientEpoch = query.get("epoch");
  const events =
    clientEpoch === null || clientEpoch === ctx.queue.epoch
      ? await ctx.queue.wait(from, wait, closed.signal)
      : [];
  if (res.writableEnded) return;
  const epoch = ctx.queue.epoch;
  if (clientEpoch !== null && clientEpoch !== epoch) {
    json(res, 200, {
      events: [],
      cursor: ctx.queue.cursor(),
      epoch,
      reset: true,
      instanceName: ctx.instanceName,
    });
    return;
  }
  // Advance over the events read, including approval prompts that have since closed.
  const next = events.length > 0 ? events[events.length - 1]!.id : from;
  const visible = events.filter(
    (e) =>
      (e.kind !== "user" || e.clarificationId === undefined) &&
      (e.kind !== "approval" || (ctx.approvals.has(e.requestId) && e.expiresAt > Date.now())) &&
      (e.kind !== "call-request" || ctx.calls.isRinging(e.callId)),
  );
  json(res, 200, {
    cursor: next,
    events: visible.map(phoneEvent),
    epoch,
    instanceName: ctx.instanceName,
  });
}

export async function handlePending(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  _method: string,
): Promise<boolean> {
  if (url.pathname === "/pending") {
    await pending(ctx, req, res, url.searchParams);
    return true;
  }
  return false;
}
