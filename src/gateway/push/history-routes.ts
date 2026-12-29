import type { TextParams } from "@kou/protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PushChannelContext } from "./context.js";
import type { QuestionResolution } from "./queue.js";
import { waiting } from "./approvals.js";
import { restoreUserAttachments } from "./events.js";
import { json } from "./http.js";
import { inSession, sessionForRoute, sessionOf } from "./session.js";

export async function handleHistory(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/history") {
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const capped = Math.min(Math.max(Number.isFinite(limit) ? limit : 100, 1), 300);
    // Without `before` the latest is read; with it we go backwards, page by page.
    const raw = url.searchParams.get("before") ?? "";
    const before = raw.trim() === "" ? Number.NaN : Number(raw);
    const sessionId = sessionForRoute(ctx, res, url.searchParams.get("sessionId") ?? undefined);
    if (sessionId === undefined) return true;
    const defaultId = sessionOf(ctx, undefined);
    const { spoken: page, events } = ctx.queue.history(sessionId, defaultId, before, capped);
    const reactions = new Map<number, string>();
    const payments = new Map<number, TextParams>();
    const resolutions = new Map<number, QuestionResolution>();
    const handoffResolutions = new Map<string, "confirmed" | "expired" | "cancelled">();
    for (const event of events) {
      if (event.kind === "reaction") reactions.set(event.messageId, event.emoji);
      if (event.kind === "payment") payments.set(event.noticeId, { result: event.result, ...(event.reason !== undefined ? { reason: event.reason } : {}) });
      if (event.kind === "question-done") {
        resolutions.set(event.questionId, { answer: event.answer, expired: event.expired });
      }
      if (event.kind === "handoff-done") handoffResolutions.set(event.handoffId, event.status);
    }
    const spoken = page.map(restoreUserAttachments);
    const messages = spoken.map((e) =>
      e.kind === "question"
        ? {
            ...e,
            role: "assistant",
            text: e.question,
            at: new Date(e.at).toISOString(),
            closed: resolutions.has(e.id),
            ...resolutions.get(e.id),
          }
        : e.kind === "handoff"
          ? {
              ...e,
              role: "assistant",
              text: e.message,
              at: new Date(e.at).toISOString(),
              closed: handoffResolutions.has(e.handoffId),
              ...(handoffResolutions.has(e.handoffId)
                ? { status: handoffResolutions.get(e.handoffId) }
                : {}),
            }
          : {
            id: e.id,
            role: e.kind === "user" ? "user" : e.kind === "progress" ? "tool" : "assistant",
            kind: e.kind,
            text:
              e.kind === "call"
                ? ""
                : e.kind === "view"
                  ? e.title
                  : e.kind === "error"
                    ? e.message
                    : "text" in e
                      ? e.text
                      : e.kind === "progress"
                        ? e.detail === ""
                          ? e.tool
                          : `${e.tool}: ${e.detail}`
                        : "",
            ...(e.kind === "call"
              ? {
                  durationSeconds: e.durationSeconds,
                  turns: e.turns,
                  callId: e.callId,
                  audio: e.audio,
                  ending: e.ending,
                  startedAt: e.startedAt,
                  items: e.items,
                  initiator: e.initiator,
                  initiatorKind: e.initiatorKind,
                  initiatorTitle: e.initiatorTitle,
                }
              : {}),
            ...((e.kind === "message" || e.kind === "user") && e.attachment !== undefined
              ? { attachment: e.attachment }
              : {}),
            ...((e.kind === "message" || e.kind === "user") && e.attachments !== undefined
              ? { attachments: e.attachments }
              : {}),
            ...((e.kind === "message" || e.kind === "user") && e.replyTo !== undefined
              ? { replyTo: e.replyTo }
              : {}),
            ...(e.kind === "user" && e.uploadId ? { uploadId: e.uploadId } : {}),
            ...(e.kind === "user" && e.todo !== undefined ? { todo: e.todo } : {}),
            ...((e.kind === "user" || e.kind === "message") && reactions.has(e.id)
              ? { reaction: reactions.get(e.id) }
              : {}),
            // The step travels with its two halves: the phone groups it by turn and does not have to
            // guess where the tool ends and the detail starts.
            ...(e.kind === "progress" ? { tool: e.tool, detail: e.detail, ...(e.outcome ? { outcome: e.outcome } : {}) } : {}),
            ...(e.kind === "error"
              ? {
                  code: e.code,
                  retryable: e.retryable,
                  actions: e.actions,
                  ...(e.userMessageId !== undefined ? { userMessageId: e.userMessageId } : {}),
                }
              : {}),
            ...(e.kind === "notice" && e.code !== undefined ? { code: e.code } : {}),
            ...(e.kind === "notice" && e.params !== undefined ? { params: { ...e.params, ...payments.get(e.id) } } : {}),
            ...(e.kind === "view"
              ? { viewId: e.viewId, title: e.title, code: e.code, format: e.format }
              : {}),
            ...(e.kind !== "call" && e.callId !== undefined ? { callId: e.callId } : {}),
            at: new Date(e.at).toISOString(),
          },
    );
    // What was left waiting for an answer is read apart: it is not part of the conversation, but without
    // this an approval that arrived with the app closed would never be seen.
    const questions = ctx.queue.pending().filter(e => e.kind === "question" && inSession(ctx, e, sessionId, defaultId));
    json(res, 200, {
      messages,
      approvals: waiting(ctx, sessionId),
      questions,
      turn: ctx.queue.openTurn(sessionId, defaultId) ?? null,
      call: ctx.live?.callIn(sessionId) ?? null,
      ...(ctx.opts.subagents !== undefined ? { subagents: ctx.opts.subagents(sessionId) } : {}),
      cursor: ctx.queue.cursor(),
      epoch: ctx.queue.epoch,
      before: spoken.length > 0 ? spoken[0].id : null,
      sessionId,
    });
    return true;
  }
  return false;
}

