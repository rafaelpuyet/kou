import { log } from "../logger.js";
import type { TurnCheckpoint } from "../session/turn-checkpoints.js";
import type { Incoming, Outgoing } from "./channel.js";
import type { BeforeTurn } from "./gateway-types.js";
import type { GatewayState } from "./gateway-state.js";
import { resolveSessionId, slot } from "./gateway-state.js";
import { begin } from "./gateway-begin.js";
import { ServerShutdownInterrupt, turnFailureReason } from "./gateway-notices.js";

/**
 * Queues a harness-injected turn (a subagent result): no aborting the turn in flight, no
 * overtaking a user message.
 */
export async function schedule(
  state: GatewayState,
  msg: Incoming,
  beforeTurn?: BeforeTurn,
  shouldStart?: () => Promise<boolean>,
): Promise<Outgoing> {
  if (state.closed) throw new ServerShutdownInterrupt("[gateway] closed");
  const channel = state.channels.get(msg.channel);
  if (!channel) throw new Error(`[gateway] channel not registered: ${msg.channel}`);
  const sessionId = resolveSessionId(state, msg.sessionId);
  const resolved: Incoming = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
  const currentSlot = slot(state, sessionId);
  const run = async (): Promise<Outgoing> => {
    while (currentSlot.inProgress !== undefined) await currentSlot.last;
    if (state.closed) throw new ServerShutdownInterrupt("[gateway] closed");
    return begin(state, resolved, channel, beforeTurn, shouldStart);
  };
  const result = currentSlot.queueTail.then(run, run);
  currentSlot.queueTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** Resumes chat turns whose checkpoint survived the death of a previous process. */
export function resumeActiveTurns(state: GatewayState): void {
  if (state.turnStore === undefined) return;
  let states: TurnCheckpoint[];
  try {
    states = state.turnStore.list("chat");
  } catch (err) {
    log.error(`[gateway] could not read turn checkpoints: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const saved of states) {
    void resumeTurn(state, saved).catch((err: unknown) => {
      log.warn(`[gateway] turn resume ended with error: ${turnFailureReason(err)}`);
    });
  }
}

async function notifyResumedTurn(
  state: GatewayState,
  saved: TurnCheckpoint,
  result: { ok: boolean; error?: unknown },
): Promise<void> {
  if (state.resumedTurnObserver === undefined) return;
  try {
    await state.resumedTurnObserver(saved, result);
  } catch (error) {
    log.warn(`[gateway] resumed turn observer failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function closeUnresumed(state: GatewayState, saved: TurnCheckpoint): void {
  for (const target of state.channels.values()) {
    try {
      target.turnStatus?.({
        turnId: saved.turnId,
        sessionId: saved.sessionId,
        state: "failed",
        reason: "Turn could not be resumed",
      });
    } catch {
      // A status is informational and other channels may still receive it.
    }
  }
}

async function resumeTurn(state: GatewayState, saved: TurnCheckpoint): Promise<void> {
  if (state.closed) return;
  const channel = state.channels.get(saved.channel);
  let sessionId: string | undefined;
  if (channel !== undefined) {
    try {
      sessionId = resolveSessionId(state, saved.sessionId);
    } catch {
      sessionId = undefined;
    }
  }
  if (channel === undefined || sessionId === undefined) {
    state.turnStore?.clear(saved.sessionId, saved.turnId);
    await notifyResumedTurn(state, saved, { ok: false, error: new Error("Turn could not be resumed") });
    closeUnresumed(state, saved);
    return;
  }
  const msg: Incoming = {
    id: saved.id,
    user: saved.user,
    channel: saved.channel,
    text: saved.text,
    sessionId,
    ...(saved.messageId !== undefined ? { messageId: saved.messageId } : {}),
    ...(saved.replyTo !== undefined ? { replyTo: saved.replyTo } : {}),
    ...(saved.replyContent !== undefined ? { replyContent: saved.replyContent } : {}),
    ...(saved.todo !== undefined ? { todo: saved.todo } : {}),
    ...(saved.name !== undefined ? { name: saved.name } : {}),
  };
  const currentSlot = slot(state, sessionId);
  while (currentSlot.inProgress !== undefined) await currentSlot.last;
  if (state.closed) return;
  // A new message may have cancelled the checkpoint while this resume waited for the slot.
  if (state.turnStore === undefined || !state.turnStore.list("chat").some((item) => item.turnId === saved.turnId && item.sessionId === saved.sessionId)) {
    closeUnresumed(state, saved);
    return;
  }
  try {
    await begin(state, msg, channel, undefined, undefined, saved);
  } catch (error) {
    await notifyResumedTurn(state, saved, { ok: false, error });
    throw error;
  }
  await notifyResumedTurn(state, saved, { ok: true });
}
