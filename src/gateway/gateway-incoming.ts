import { schedule } from "./gateway-schedule.js";
import { interpretAnswer } from "../tools/ask-user.js";
import type { Incoming, Outgoing } from "./channel.js";
import type { GatewayState } from "./gateway-state.js";
import { resolveSessionId, slot, stopCheckpoint, traceEvent } from "./gateway-state.js";
import { resolvePendingAsk } from "./gateway-ask.js";
import { begin } from "./gateway-begin.js";
import { SupersededInterrupt } from "./gateway-notices.js";

export async function incoming(state: GatewayState, msg: Incoming): Promise<Outgoing> {
  try {
    return await receive(state, msg);
  } catch (err) {
    // The caller drops its durable copy when this settles, so the message must be stored first.
    if (err instanceof SupersededInterrupt) await err.stored;
    throw err;
  }
}

async function receive(state: GatewayState, msg: Incoming): Promise<Outgoing> {
  if (msg.clarificationId !== undefined || msg.afterCall || (msg.voice === undefined && slot(state, resolveSessionId(state, msg.sessionId)).inCall?.())) return schedule(state, msg);
  const channelName = msg.channel;
  const msgText = msg.text;
  const msgUser = msg.user;
  const channel = state.channels.get(channelName);
  if (!channel) throw new Error(`[gateway] channel not registered: ${channelName}`);
  if (!msgText || msgText.trim() === "") throw new Error("[gateway] empty text");
  const sessionId = resolveSessionId(state, msg.sessionId);
  const resolved: Incoming = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
  // A pending question consumes this message: the turn that called `clarify` is still on the
  // stack, so the answer resolves its tool instead of aborting it. A loose message falls through.
  const askKey = `${channelName}:${msgUser}:${sessionId}`;
  const pendingAsk = state.pendingAsks.get(askKey);
  if (pendingAsk !== undefined) {
    const verdict = interpretAnswer(msgText, pendingAsk.options, pendingAsk.freeText);
    if (verdict.kind === "invalid") {
      await traceEvent(state, "gateway:answer", `${channelName} ${msgUser}: (invalid answer)`);
      return { user: msgUser, channel: channelName, text: "", sessionId };
    }
    if (verdict.kind === "free-text") {
      pendingAsk.freeText = true;
      await traceEvent(state, "gateway:answer", `${channelName} ${msgUser}: (answer in their own words)`);
      return { user: msgUser, channel: channelName, text: "", sessionId };
    }
    if (verdict.kind === "option") {
      resolvePendingAsk(state, askKey, { status: "answered", answer: verdict.answer });
      await traceEvent(state, "gateway:answer", `${channelName} ${msgUser}: (answer)`);
      return { user: msgUser, channel: channelName, text: "", sessionId };
    }
    // Loose text is not the answer: drop the question instead of leaving it stuck.
    state.pendingAsks.delete(askKey);
    await traceEvent(state, "gateway:answer", `${channelName} ${msgUser}: (not an answer)`);
  }
  // The abort reason names the interrupt, so the loop tells it from a provider failure.
  stopCheckpoint(state, sessionId);
  slot(state, sessionId).inProgress?.abort(new SupersededInterrupt());
  return begin(state, { ...resolved, text: msgText, user: msgUser, channel: channelName }, channel);
}
