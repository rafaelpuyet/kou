import { log } from "../../logger.js";
import { attachLiveCall, type CallOwner, type VoiceTurn } from "../call/live.js";
import { incompleteCalls, recoverCall } from "../call/recording.js";
import type { PushChannelContext } from "./context.js";
import { consumeTicket } from "./auth.js";
import { seedHistory } from "./seed.js";
import { sessionOf } from "./session.js";
import { transcribeSafely } from "./voice-uploads.js";

export function configureCall(ctx: PushChannelContext, opts: { turn: (text: string, run: VoiceTurn) => Promise<string>; speak: (text: string) => Promise<Uint8Array>; warm?: () => Promise<void>; hold?: () => () => void; language?: () => string }): void {
  ctx.opts.callTurn = opts.turn;
  ctx.opts.callSpeak = opts.speak;
  ctx.opts.callWarm = opts.warm;
  ctx.opts.callHold = opts.hold;
  ctx.opts.callLanguage = opts.language;
  attachLive(ctx, );
}

export function ring(ctx: PushChannelContext, reason: string, context: string | undefined, initiator: string, signal?: AbortSignal, owner?: CallOwner, chatSessionId?: string) {
  if (ctx.live?.busy()) {
    return Promise.resolve({ answered: false, reason: "The user is already in an in-app call." });
  }
  if (ctx.live === null || ctx.devices.count() === 0) {
    return Promise.resolve({
      answered: false,
      reason: "No device is available for an in-app call.",
    });
  }
  if (ctx.opts.callWarm !== undefined) {
    void ctx.opts.callWarm().catch((err: unknown) =>
      log.warn(`[call] voice warm failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  // Resolved once: the session may be deleted before the invitation ends.
  const session = chatSessionId?.trim() ? sessionOf(ctx, chatSessionId) : undefined;
  return ctx.calls.request(reason, context, initiator, signal, owner, session);
}

export function attachLive(ctx: PushChannelContext): void {
  if (ctx.live !== null || ctx.server === null) return;
  const turn = ctx.opts.callTurn;
  const speak = ctx.opts.callSpeak;
  if (turn === undefined || speak === undefined) return;
  ctx.queue.call = {
    of: (sessionId) => ctx.live?.callIn(sessionId),
    sent: ({ kind, sessionId }) => {
      if (kind === "question" || kind === "approval" || kind === "handoff") ctx.live?.announce(sessionId!, kind);
    },
  };
  ctx.live = attachLiveCall(ctx.server, {
    devices: ctx.devices,
    consumeTicket: (ticket) => consumeTicket(ctx, ticket, "call-live"),
    dataDir: ctx.opts.dataDir,
    resolveSession: (id) => sessionOf(ctx, id),
    isRinging: (id) => ctx.calls.isRinging(id),
    isRingingAny: () => ctx.calls.isRingingAny(),
    accept: (id) => ctx.calls.take(id),
    onOpen: ({ id, chatSessionId }) => {
      ctx.queue.push({ kind: "call-live", sessionId: sessionOf(ctx, chatSessionId), callId: id });
    },
    onHangUp: (id) => ctx.calls.hangUp(id),
    transcribe: (audio, name) => transcribeSafely(ctx, audio, name),
    turn,
    speak,
    ...(ctx.opts.callLanguage !== undefined ? { language: ctx.opts.callLanguage } : {}),
    onSpeech: (id, said, since) => {
      // What the person says next answers the question they had in front of them.
      for (const event of ctx.queue.pending()) {
        if (event.kind === "question" && event.callId === id && event.at < since) {
          ctx.queue.push({ kind: "question-done", sessionId: event.sessionId, questionId: event.id, answer: said });
        }
      }
    },
    ...(ctx.opts.callWarm !== undefined ? { warmVoice: ctx.opts.callWarm } : {}),
    ...(ctx.opts.callReturnMs !== undefined ? { returnMs: ctx.opts.callReturnMs } : {}),
    ...(ctx.opts.callHold !== undefined ? { holdVoiceModels: ctx.opts.callHold } : {}),
    onCall: ({ id, startedAt, endedAt, turns, audio, chatSessionId, ending }) => {
      ctx.queue.push({
        kind: "call",
        sessionId: chatSessionId ?? sessionOf(ctx, undefined),
        callId: id,
        ...ctx.queue.callOrigin(id),
        audio,
        ending,
        ...ctx.queue.callItems(id),
        startedAt,
        at: endedAt,
        durationSeconds: Math.max(1, Math.round((endedAt - startedAt) / 1000)),
        turns,
      });
    },
  });
  log.info("[call] live websocket ready at /call/live");
}

/** Saves the calls that a crash cut, with everything that was on disk. */
export async function restoreCallHistory(ctx: PushChannelContext): Promise<void> {
  const { dataDir } = ctx.opts;
  if (dataDir === undefined) return;
  try {
    const cut = incompleteCalls(dataDir).filter(({ id }) => ctx.queue.byReference("call", id) === undefined);
    if (cut.length > 0) seedHistory(ctx, );
    for (const call of cut) {
      const { id, startedAt, endedAt, initiator, chatSessionId, turns, audio, ending, settle } = await recoverCall(dataDir, call);
      let sessionId = sessionOf(ctx, undefined);
      try {
        sessionId = sessionOf(ctx, chatSessionId);
      } catch {
        // its chat no longer exists
      }
      ctx.queue.push({
        kind: "call",
        sessionId,
        callId: id,
        at: endedAt,
        durationSeconds: Math.round((endedAt - startedAt) / 1000),
        turns,
        audio,
        ending,
        startedAt,
        ...ctx.queue.callItems(id),
        ...ctx.queue.callOrigin(id, initiator),
      });
      await settle();
    }
  } catch (err) {
    log.warn(`[call] could not recover incomplete recordings: ${String(err)}`);
  }
}
