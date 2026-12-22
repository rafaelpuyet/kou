import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MessageRequestSchema, RetryRequestSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { isRetiredDraftApproval, sanitizeTodo } from "./events.js";
import { json, MAX_TEXT, readRequest } from "./http.js";
import { dispatchUserEvent, enqueueMessage } from "./messages.js";
import { findRetryTarget, retryErrorFor } from "./retry.js";
import { inSession, sessionForRoute, sessionOf } from "./session.js";

export async function handleChatRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/message") {
    const body = await readRequest(req, res, MessageRequestSchema);
    if (!body) return true;
    const text = body.text.trim();
    const todo = sanitizeTodo(body.todo);
    if (text === "" && todo === undefined) {
      json(res, 400, { error: "empty text" });
      return true;
    }
    // It is rejected whole: a message cut in half is no longer what the person wrote.
    if (text.length > MAX_TEXT) {
      json(res, 413, { error: `the message exceeds ${MAX_TEXT} characters` });
      return true;
    }
    if (ctx.handler === null) {
      json(res, 503, { error: "channel has no agent" });
      return true;
    }
    const sessionId = sessionForRoute(ctx, res, body.sessionId);
    if (sessionId === undefined) return true;
    const receipt = body.deliveryId ? {
      deliveryId: body.deliveryId,
      deliveryHash: createHash("sha256").update(JSON.stringify([sessionId, text, body.replyTo, todo])).digest("hex"),
    } : undefined;
    const prior = receipt && ctx.queue.userUpload("delivery:" + receipt.deliveryId);
    if (prior) {
      if (prior.deliveryHash === receipt?.deliveryHash) json(res, 202, { ok: true });
      else json(res, 409, { error: "delivery_id_conflict" });
      return true;
    }
    const event = enqueueMessage(ctx, text, body.replyTo, todo, sessionId, undefined, receipt);
    json(res, 202, { ok: true });
    await dispatchUserEvent(ctx, event);
    return true;
  }
  if (method === "POST" && url.pathname === "/retry") {
    const body = await readRequest(req, res, RetryRequestSchema, {});
    if (!body) return true;
    const { userMessageId } = body;
    if (ctx.handler === null) {
      json(res, 503, { error: "channel has no agent" });
      return true;
    }
    const sessionId = sessionForRoute(ctx, res, body.sessionId);
    if (sessionId === undefined) return true;
    if (userMessageId !== undefined) {
      const event = ctx.queue.event(userMessageId);
      if (
        event?.kind === "user" &&
        isRetiredDraftApproval(event) &&
        inSession(ctx, event, sessionId, sessionOf(ctx, undefined))
      ) {
        json(res, 409, { error: "draft approval is retired; check what completed before resuming" });
        return true;
      }
    }
    const target = findRetryTarget(ctx, userMessageId, sessionId);
    if (!target) {
      json(res, 404, { error: "nothing to retry" });
      return true;
    }
    const errorId = retryErrorFor(ctx, target, sessionId, body.errorId);
    if (body.errorId !== undefined && body.errorId !== errorId) {
      json(res, 400, { error: "invalid error target" });
      return true;
    }
    ctx.queue.pushMany([{
      kind: "retry", sessionId, userMessageId: target.id,
      ...(errorId !== undefined ? { errorId } : {}),
    }]);
    json(res, 202, { ok: true });
    await dispatchUserEvent(ctx, target);
    return true;
  }
  return false;
}

