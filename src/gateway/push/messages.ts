import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { log } from "../../logger.js";
import { mediaType } from "../../media-type.js";
import type {
  ChannelErrorSource,
  DeliveryBubble,
  Outgoing,
  ProgressEvent,
  TurnStatus,
} from "../channel.js";
import type { TurnError } from "../turn-error.js";
import { MAX_UPLOAD, mediaPaths, stripMedia } from "./http.js";
import type { PushChannelContext } from "./context.js";
import type { PushAttachment, PushEvent, PushTodo } from "./queue.js";
import { describeReplyEvent, isRetiredDraftApproval } from "./events.js";
import { notifyUnread, readByWriting } from "./read-state.js";
import { sessionOf } from "./session.js";
import { SessionError } from "../../session/sessions.js";
import { createTurnCheckpointStore } from "../../session/turn-checkpoints.js";

/** One user, one conversation: the channel does not need to tell people apart. */
const OWNER = "owner";

export async function send(ctx: PushChannelContext, out: Outgoing): Promise<"queued" | "failed"> {
  if (out.replyTo !== undefined && !ctx.queue.hasMessage(out.replyTo)) return "failed";
  const [draft] = prepareDelivery(ctx, [out]);
  if (!draft) return "failed";
  const event = ctx.queue.push(draft);
  notifyMessage(ctx, event, {
    sessionId: event.sessionId ?? sessionOf(ctx, out.sessionId),
    ...(out.noticeCode !== undefined ? { noticeCode: out.noticeCode } : {}),
    ...(out.noticeParams !== undefined ? { noticeParams: out.noticeParams } : {}),
  });
  return "queued";
}

/** The notification names what was sent, so a photo without a caption is announced too. */
function notifyMessage(ctx: PushChannelContext, event: PushEvent, extra: Record<string, unknown> & { sessionId: string }): void {
  if (event.kind !== "message" && event.kind !== "notice") return;
  const files = event.kind === "notice" ? [] : (event.attachments ?? (event.attachment ? [event.attachment] : []));
  const first = files[0];
  const text = event.text.trim();
  notifyUnread(ctx, event, text || first?.name || "", "message", {
    ...extra,
    ...(first ? { media: { path: first.path, mime: first.mime, name: first.name, count: files.length, caption: text !== "" } } : {}),
  });
}

export async function react(ctx: PushChannelContext, _user: string, messageId: number, emoji: string): Promise<void> {
  if (!ctx.queue.hasMessage(messageId)) throw new Error("No matching message");
  const target = ctx.queue.event(messageId);
  ctx.queue.push({
    kind: "reaction",
    sessionId: sessionOf(ctx, target?.sessionId),
    messageId,
    emoji,
  });
}

export function showView(ctx: PushChannelContext, view: { title: string; code: string; format: "html" | "svg"; sessionId?: string }): void {
  const sessionId = sessionOf(ctx, view.sessionId);
  const event = ctx.queue.push({
    kind: "view",
    sessionId,
    viewId: randomUUID(),
    title: view.title,
    code: view.code,
    format: view.format,
  });
  notifyUnread(ctx, event, view.title.trim() || "View", "view", { sessionId });
}

export function replyContext(ctx: PushChannelContext, replyTo: number): string | undefined {
  const target = ctx.queue.event(replyTo);
  return target === undefined ? undefined : describeReplyEvent(target, ctx.opts.dataDir ?? "data");
}

export function enqueueMessage(ctx: PushChannelContext, text: string, replyTo?: number, todo?: PushTodo, sessionId?: string, attachments?: PushAttachment[], receipt?: { deliveryId: string; deliveryHash: string }): Extract<PushEvent, { kind: "user" }> {
  const resolved = sessionOf(ctx, sessionId);
  const valid = replyTo !== undefined && replyContext(ctx, replyTo) !== undefined;
  const list = attachments !== undefined && attachments.length > 0 ? attachments : undefined;
  const event = ctx.queue.pushMany([{
    kind: "user",
    ...(receipt ? { uploadId: receipt.deliveryId, deliveryHash: receipt.deliveryHash } : {}),
    sessionId: resolved,
    text,
    ...(valid ? { replyTo } : {}),
    ...(todo !== undefined ? { todo } : {}),
    ...(list !== undefined
      ? { attachments: list, ...(list.length === 1 ? { attachment: list[0] } : {}) }
      : {}),
  }])[0] as Extract<PushEvent, { kind: "user" }>;
  readByWriting(ctx, event);
  return event;
}

/** Messages whose turn resumes from its checkpoint: dispatching them too would run them twice. */
export function checkpointedMessages(ctx: PushChannelContext): Set<string> {
  const { dataDir } = ctx.opts;
  return new Set(dataDir === undefined ? [] : createTurnCheckpointStore(dataDir).list("chat").map((turn) => turn.id));
}

/** A message to a session in a call waits for the call to end; an answer goes into the call.
 *  A handler that throws left the message unrun: its dispatch stays pending for the next start. */
export async function dispatchUserEvent(ctx: PushChannelContext, event: Extract<PushEvent, { kind: "user" }>): Promise<void> {
  if (ctx.handler === null) return;
  if (isRetiredDraftApproval(event)) {
    ctx.queue.dispatched(event.id);
    return;
  }
  const sessionId = event.sessionId ?? sessionOf(ctx, undefined);
  if (event.clarificationId !== undefined && ctx.live?.tell(sessionId, event.text)) {
    ctx.queue.dispatched(event.id);
    return;
  }
  const afterCall = await ctx.live?.released(sessionId);
  if (ctx.handler === null) return;
  const replyContent = event.replyTo !== undefined ? replyContext(ctx, event.replyTo) : undefined;
  await ctx.handler({
    id: `push-${event.id}`,
    user: OWNER,
    channel: ctx.name,
    text: event.text,
    messageId: event.id,
    ...(event.clarificationId !== undefined ? { clarificationId: event.clarificationId } : {}),
    sessionId,
    ...(afterCall ? { afterCall } : {}),
    ...(event.replyTo !== undefined && replyContent !== undefined
      ? { replyTo: event.replyTo, replyContent }
      : {}),
    ...(event.todo !== undefined ? { todo: event.todo } : {}),
  });
  ctx.queue.dispatched(event.id);
}

export async function sendBubbles(ctx: PushChannelContext, out: Outgoing & { bubbles: readonly DeliveryBubble[] }): Promise<"delivered" | "failed"> {
  if (out.replyTo !== undefined && !ctx.queue.hasMessage(out.replyTo)) return "failed";
  const sessionId = sessionOf(ctx, out.sessionId);
  const events = prepareDelivery(ctx, out.bubbles.map(bubble => ({ ...bubble, replyTo: out.replyTo, sessionId })));
  if (events.length === 0) return "failed";
  for (const event of ctx.queue.pushMany(events)) {
    notifyMessage(ctx, event, { sessionId: event.sessionId ?? sessionId });
  }
  return "delivered";
}

type Message = Pick<Outgoing,
  "text" | "media" | "attachment" | "notice" | "noticeCode" | "noticeParams" | "buttons" | "replyTo" | "sessionId"
>;

function prepareDelivery(ctx: PushChannelContext, messages: readonly Message[]) {
  const batch = { copies: [] as PushAttachment[], missing: false };
  const events = messages.map(message => messageEvent(ctx, message, batch));
  if (!batch.missing) return events;
  for (const copy of batch.copies) rmSync(copy.path, { force: true });
  return [];
}

// Historical imports can keep the text even when the original file no longer exists.
export function messageEvent(ctx: PushChannelContext, out: Message, batch?: { copies: PushAttachment[]; missing: boolean }) {
  const markers = mediaPaths(out.text);
  const marked = out.attachment === undefined && out.media === undefined ? markers : [];
  const sources =
    out.media ?? (out.attachment === undefined ? marked.slice(0, 9) : [out.attachment.path]);
  const caption = sources.reduce(
    (text, source) => text.split(`MEDIA:${source}`).join(""),
    out.text,
  );
  const parked = sources
    .map((source) => parkAttachment(ctx, source))
    .filter((a): a is PushAttachment => a !== undefined);
  if (batch) {
    batch.copies.push(...parked);
    batch.missing ||= parked.length !== sources.length || marked.length > sources.length;
  }
  const base = {
    sessionId: sessionOf(ctx, out.sessionId),
    text: markers.length === 0 ? out.text : stripMedia(caption),
    ...(out.replyTo !== undefined ? { replyTo: out.replyTo } : {}),
    ...(parked.length === 1 ? { attachment: parked[0] } : {}),
    ...(parked.length > 1 ? { attachments: parked } : {}),
  };
  if (out.notice === true) {
    return {
      ...base,
      kind: "notice" as const,
      ...(out.noticeCode !== undefined ? { code: out.noticeCode } : {}),
      ...(out.noticeParams !== undefined ? { params: out.noticeParams } : {}),
    };
  }
  return {
    ...base,
    kind: "message" as const,
    ...(out.buttons !== undefined ? { buttons: out.buttons } : {}),
  };
}

export function parkAttachment(ctx: PushChannelContext, path: string): PushAttachment | undefined {
  try {
    const bytes = readFileSync(path);
    if (bytes.length === 0 || bytes.length > MAX_UPLOAD) {
      log.warn(`[push] attachment refused: ${bytes.length} bytes`);
      return undefined;
    }
    const dir = join(ctx.opts.dataDir ?? "data", "inbox");
    mkdirSync(dir, { recursive: true });
    const name = basename(path).replace(/[^\w.\- ]+/g, "_") || "file";
    const copy = join(dir, `${Date.now()}-${randomBytes(8).toString("hex")}-${name}`);
    writeFileSync(copy, bytes);
    return { path: copy, mime: mediaType(copy), name, bytes: bytes.length };
  } catch (err) {
    log.warn(`[push] attachment failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

export function turnStatus(ctx: PushChannelContext, event: TurnStatus): void {
  ctx.queue.push({ kind: "turn-status", ...event, sessionId: sessionOf(ctx, event.sessionId) });
}

export function subagents(ctx: PushChannelContext, sessionId: string, active: number, items: Array<{ id: string; name: string }>): void {
  let resolved: string;
  try {
    resolved = sessionOf(ctx, sessionId);
  } catch (err) {
    // The owning chat session was deleted while its subagent was still finishing.
    if (err instanceof SessionError && err.code === "not_found") return;
    throw err;
  }
  ctx.queue.push({ kind: "subagents", sessionId: resolved, active, items });
}

export function sessionsChanged(ctx: PushChannelContext): void {
  ctx.queue.push({ kind: "sessions-changed" });
}

export function error(ctx: PushChannelContext, event: TurnError, source?: ChannelErrorSource): void {
  ctx.queue.push({
    kind: "error",
    sessionId: sessionOf(ctx, source?.sessionId),
    code: event.code,
    message: event.message,
    retryable: event.retryable,
    ...(event.profileFailure ? { profileFailure: true } : {}),
    actions: event.actions,
    ...(source?.userMessageId !== undefined ? { userMessageId: source.userMessageId } : {}),
  });
}

export function progress(ctx: PushChannelContext, _user: string, ev: ProgressEvent): void {
  ctx.queue.push({
    kind: "progress",
    sessionId: sessionOf(ctx, ev.sessionId),
    tool: ev.tool,
    detail: ev.detail,
    ...(ev.outcome ? { outcome: ev.outcome } : {}),
  });
}

