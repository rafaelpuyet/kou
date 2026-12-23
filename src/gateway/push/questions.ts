import type { IncomingMessage, ServerResponse } from "node:http";
import type { AskOutcome, AskQuestion } from "../../tools/ask-user.js";
import { json, MAX_AUDIO_UPLOAD, MAX_TEXT, readBytes } from "./http.js";
import { dispatchUserEvent } from "./messages.js";
import type { PushChannelContext } from "./context.js";
import type { PushQuestion } from "./queue.js";
import { notifyUnread } from "./read-state.js";
import { sessionOf } from "./session.js";
import { transcribeSafely } from "./voice-uploads.js";
import { log } from "../../logger.js";

export async function ask(ctx: PushChannelContext, request: AskQuestion, signal?: AbortSignal, sessionId?: string): Promise<AskOutcome> {
  signal?.throwIfAborted();
  const session = sessionOf(ctx, sessionId);
  if (ctx.queue.pending().some(e => e.kind === "question" && e.sessionId === session)) {
    throw new Error("A question is already pending in this session");
  }
  const { question, options, questions } = request;
  const event = ctx.queue.push({
    kind: "question",
    sessionId: session,
    question,
    options: [...(options ?? [])],
    ...(questions ? { questions } : {}),
  });
  notifyUnread(ctx, event, question, "question", { sessionId: session });
  return { status: "pending", id: event.id };
}

function settle(ctx: PushChannelContext, event: PushQuestion, answers: string[] | null): void {
  const sessionId = event.sessionId;
  const fields = event.questions ?? [event];
  const answer = answers?.length === 1 ? answers[0] : answers?.map((value, i) => (i + 1) + ". " + value).join("\n");
  const result = { kind: "question-done" as const, sessionId, questionId: event.id, ...(answer ? { answer } : {}) };
  // Closing the card and recording work for the next safe turn must survive a crash together.
  const [done, message] = answers === null ? [ctx.queue.push(result)] : ctx.queue.pushMany([
    result,
    { kind: "user", sessionId, clarificationId: event.id,
      text: fields.map((field, i) => field.question + "\n" + answers[i]).join("\n\n") },
  ]);
  void ctx.notify?.notify(answer ? "Question answered" : "Question cancelled", done!.id, "question-done",
    { sessionId, questionId: event.id, expired: false });
  if (message?.kind === "user") {
    void dispatchUserEvent(ctx, message).catch(err => log.error("[push] answer dispatch failed", err));
  }
}

function openQuestion(ctx: PushChannelContext, res: ServerResponse, id: number, replay = false): PushQuestion | undefined {
  const event = ctx.queue.pending().find(e => e.kind === "question" && e.id === id);
  if (event?.kind === "question") return event;
  const done = ctx.queue.byReference("question-done", id);
  if (replay && done?.kind === "question-done" && done.answer !== undefined) {
    json(res, 200, { ok: true, answer: done.answer });
  } else {
    json(res, 404, { error: "No pending question with that id" });
  }
  return undefined;
}

export function answerQuestion(ctx: PushChannelContext, res: ServerResponse, id: number, reply: string | string[] | null): void {
  const event = openQuestion(ctx, res, id);
  if (!event) return;
  const answers = reply === null ? null : Array.isArray(reply) ? reply : [reply.trim()];
  if (answers && (answers.length !== (event.questions?.length ?? 1) || answers.some(a => !a) || answers.join("\n").length > MAX_TEXT)) {
    json(res, 400, { error: "Expected one non-empty answer per question within the message limit" });
    return;
  }
  settle(ctx, event, answers);
  json(res, 200, { ok: true });
}

export async function answerAudio(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse, params: URLSearchParams): Promise<void> {
  const id = Number(params.get("id"));
  const name = params.get("name");
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    name === null ||
    !/^[\w. -]{1,76}\.wav$/i.test(name)
  ) {
    json(res, 400, { error: "Expected a question id and a WAV filename" });
    return;
  }
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "audio/wav") {
    json(res, 415, { error: "Expected audio/wav" });
    return;
  }
  const original = openQuestion(ctx, res, id, true);
  if (!original) return;
  if ((original.questions?.length ?? 1) > 1) {
    json(res, 400, { error: "Complete all questions before sending" });
    return;
  }
  const bytes = await readBytes(req, MAX_AUDIO_UPLOAD);
  if (bytes.length === 0) {
    json(res, 400, { error: "Empty audio" });
    return;
  }
  const pending = openQuestion(ctx, res, id, true);
  if (pending === undefined) return;
  const transcription = ctx.questionAudio.get(id) ?? transcribeSafely(ctx, bytes, name);
  ctx.questionAudio.set(id, transcription);
  const answer = await transcription;
  if (ctx.questionAudio.get(id) === transcription) ctx.questionAudio.delete(id);
  if (openQuestion(ctx, res, id, true) === undefined) return;
  if (answer === null || answer.length > MAX_TEXT) {
    json(res, 422, { error: "Could not transcribe a usable answer" });
    return;
  }
  settle(ctx, pending, [answer]);
  json(res, 200, { ok: true, answer });
}

