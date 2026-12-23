import { log } from "../../logger.js";
import { attachLiveCall, type CallOwner, type VoiceTurn } from "../call/live.js";
import { incompleteCalls } from "../call/recording.js";
import type { PushChannelContext } from "./context.js";
import { consumeTicket } from "./auth.js";
import { seedHistory } from "./seed.js";
import { sessionOf } from "./session.js";
import { transcribeSafely } from "./voice-uploads.js";

export function configureCall(ctx: PushChannelContext, opts: { turn: (text: string, run: VoiceTurn) => Promise<string>; speak: (text: string) => Promise<Uint8Array>; warm?: () => Promise<void>; hold?: () => () => void }): void {
  ctx.opts.callTurn = opts.turn;
  ctx.opts.callSpeak = opts.speak;
  ctx.opts.callWarm = opts.warm;
  ctx.opts.callHold = opts.hold;
  attachLive(ctx, );
}

export function ring(ctx: PushChannelContext, reason: string, context: string | undefined, initiator: string, signal?: AbortSignal, owner?: CallOwner, chatSessionId?: string) {
  if (ctx.live !== null && ctx.live.clients.size > 0) {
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
  ctx.live = attachLiveCall(ctx.server, {
    devices: ctx.devices,
    consumeTicket: (ticket) => consumeTicket(ctx, ticket, "call-live"),
    dataDir: ctx.opts.dataDir,
    ...(ctx.opts.resolveSession !== undefined ? { resolveSession: ctx.opts.resolveSession } : {}),
    isRinging: (id) => ctx.calls.isRinging(id),
    isRingingAny: () => ctx.calls.isRingingAny(),
    accept: (id) => ctx.calls.take(id),
    onHangUp: (id) => ctx.calls.hangUp(id),
    transcribe: (audio, name) => transcribeSafely(ctx, audio, name),
    turn,
    speak,
    ...(ctx.opts.callWarm !== undefined ? { warmVoice: ctx.opts.callWarm } : {}),
    ...(ctx.opts.callHold !== undefined ? { holdVoiceModels: ctx.opts.callHold } : {}),
    onCall: ({ id, startedAt, endedAt, turns, audio, chatSessionId }) => {
      ctx.queue.push({
        kind: "call",
        sessionId: chatSessionId ?? sessionOf(ctx, undefined),
        callId: id,
        ...ctx.queue.callOrigin(id),
        audio,
        at: endedAt,
        durationSeconds: Math.max(1, Math.round((endedAt - startedAt) / 1000)),
        turns,
      });
    },
  });
  log.info("[call] live websocket ready at /call/live");
}

export function restoreCallHistory(ctx: PushChannelContext): void {
  const { dataDir } = ctx.opts;
  if (dataDir === undefined) return;
  try {
    const interrupted = incompleteCalls(dataDir);
    if (interrupted.length === 0) return;
    seedHistory(ctx, );
    for (const { id, startedAt, initiator } of interrupted) {
      if (ctx.queue.byReference("call", id)) continue;
      ctx.queue.push({
        kind: "call",
        sessionId: sessionOf(ctx, undefined),
        callId: id,
        at: startedAt,
        durationSeconds: 0,
        turns: [],
        audio: "incomplete",
        ...ctx.queue.callOrigin(id, initiator),
      });
    }
  } catch (err) {
    log.warn(`[call] could not recover incomplete recordings: ${String(err)}`);
  }
}

