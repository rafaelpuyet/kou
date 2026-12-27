import { log } from "../logger.js";
import type { TurnCheckpoint, TurnCheckpointController } from "../session/turn-checkpoints.js";
import type { TranscriptMessage } from "../session/index.js";
import { isSilentText, stripSilentMessages } from "../tools/send-message.js";
import type { DeliveryButton } from "../tools/send-message.js";
import type { PreApprover } from "../tools/context/context.js";
import { AskDeadline, questionOptions, questionText } from "../tools/ask-user.js";
import type { AskOutcome, AskQuestion } from "../tools/ask-user.js";
import type { Channel, DeliveryBubble, Incoming, Outgoing, ProgressEvent } from "./channel.js";
import type { TurnLiveness } from "./turn-liveness.js";
import type { LoopContext, LoopResult, BeforeTurn } from "./gateway-types.js";
import type { TurnMetrics } from "./gateway-metrics.js";
import type { GatewayState } from "./gateway-state.js";
import { fireReview, recordWaiting, resolveSessionId, slot, traceEvent } from "./gateway-state.js";
import { awaitAnswer, cancelPendingAsk } from "./gateway-ask.js";
import { waitForTurn } from "./gateway-notices.js";

export async function executeTurn(
  state: GatewayState,
  msg: Incoming,
  userMessage: TranscriptMessage,
  userMessageStored: boolean,
  channel: Channel,
  signal: AbortSignal,
  liveness: TurnLiveness,
  onPhase: NonNullable<LoopContext["onPhase"]>,
  afterClose: NonNullable<LoopContext["afterClose"]>,
  onStarted: () => void,
  beforeTurn?: BeforeTurn,
  metrics?: TurnMetrics,
  checkpoint?: TurnCheckpointController,
  resume?: TurnCheckpoint,
): Promise<{ outgoing: Outgoing; end: LoopResult["end"] }> {
  const sessionId = msg.sessionId ?? resolveSessionId(state, undefined);
  signal.throwIfAborted();
  liveness.touch();
  // Fresh bubble per turn: an interrupt must not reuse the previous turn's progress message.
  await waitForTurn(channel.resetProgress?.(msg.user), signal);
  await waitForTurn(traceEvent(state, "gateway:in", `${msg.channel} ${msg.user}: ${msg.text}`), signal);
  signal.throwIfAborted();
  // Live progress: the loop emits, the channel renders (the phone = bubble + typing).
  // Internal turns keep their tool activity out of the chat channel.
  const flush = msg.name === undefined || msg.voice !== undefined ? channel.progress?.bind(channel) : undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const onProgress =
    flush === undefined
      ? undefined
      : (p: ProgressEvent): void => {
          // Delivery tools and reactions publish their own events; `clarify` already emits
          // its own question event, so a progress row for it would duplicate the card.
          if (
            p.tool === "send_message" ||
            p.tool === "react_to_message" ||
            p.tool === "clarify"
          ) {
            return;
          }
          if (msg.name !== undefined && p.outcome === undefined) return;
          // Drop stale progress so it cannot pollute the next turn's fresh bubble.
          if (signal.aborted) return;
          liveness.touch();
          chain = chain.then(() => (signal.aborted ? undefined : flush(msg.user, { ...p, sessionId }))).catch(() => undefined);
        };
  // Includes the messages of earlier turns cut before they could record theirs.
  await waitForTurn(recordWaiting(state, sessionId), signal);
  // Everything is stored as it is produced: the close only records how the turn ended.
  const collected: TranscriptMessage[] = resume === undefined && userMessageStored ? [userMessage] : [];
  let loopReported = false;
  const appendTurn = async (batch: TranscriptMessage[]): Promise<void> => {
    signal.throwIfAborted();
    loopReported = true;
    liveness.touch();
    const clean = stripSilentMessages(batch);
    if (clean.length === 0) return;
    collected.push(...clean);
    await state.session?.recordTurn(clean, sessionId);
  };
  // Only `send_message` delivers: plain content is private, so a turn that never calls it delivers nothing.
  const deliver = async (
    text: string, buttons?: readonly DeliveryButton[], phase: "delivering" | "approval" = "delivering",
  ): Promise<void> => {
    signal.throwIfAborted();
    if (isSilentText(text)) return;
    log.info(`[deliver] message ${text.trim().length} chars`);
    onPhase(phase);
    await channel.send({ user: msg.user, channel: msg.channel, sessionId, text, ...(buttons ? { buttons: [...buttons] } : {}) });
  };
  const sendBubbles = async (bubbles: readonly DeliveryBubble[], replyTo?: number) => {
    signal.throwIfAborted();
    // Quoting the message that opened this turn adds nothing: deliver it as a plain message.
    const quote = replyTo !== undefined && replyTo !== msg.messageId ? replyTo : undefined;
    if (quote !== undefined && channel.supportsReplies !== true) return "failed";
    await chain;
    signal.throwIfAborted();
    onPhase("delivering");
    const target = { user: msg.user, channel: msg.channel, sessionId, ...(quote === undefined ? {} : { replyTo: quote }) };
    if (channel.sendBubbles !== undefined) {
      return channel.sendBubbles({ ...target, text: "", bubbles });
    }
    let queued = false;
    for (const bubble of bubbles) {
      signal.throwIfAborted();
      const status = await channel.send({ ...target, ...bubble });
      if (status === "failed") return "failed";
      queued ||= status === "queued";
    }
    return queued ? "queued" : "delivered";
  };
  const deliverBubbles = async (bubbles: readonly DeliveryBubble[], replyTo?: number) => {
    const status = await sendBubbles(bubbles, replyTo);
    if (metrics !== undefined && !signal.aborted) {
      if (status !== "failed") metrics.bubbles += bubbles.length;
      metrics.delivered = status === "delivered" || status === undefined;
      metrics.reason = status ?? "delivered";
    }
    return status;
  };
  // Channels without a native question use the conversation's next message or choice button.
  const deadline = new AskDeadline(state.questionTimeoutMs);
  const askKeys = new Set<string>();
  let nativeWaits = 0;
  const ask = async (question: AskQuestion, toolSignal?: AbortSignal): Promise<AskOutcome> => {
    signal.throwIfAborted();
    if (channel.ask !== undefined) {
      return channel.ask(question, toolSignal ?? signal, sessionId);
    }
    const key = `${msg.channel}:${msg.user}:${sessionId}`;
    askKeys.add(key);
    try {
      const options = questionOptions(question.options);
      // Register the wait BEFORE delivering, so a reply that lands during the send resolves it.
      const pending = awaitAnswer(state, key, [...(question.options ?? [])], deadline, toolSignal ?? signal);
      const token = state.pendingAsks.get(key)?.token;
      const buttons =
        options.length > 0 && channel.onAnswer !== undefined && token !== undefined
          ? options.map((label, i) => ({ text: label, callback_data: `kou:answer:${token}:${i}` }))
          : undefined;
      try {
        await deliver(questionText(question.question, options), buttons, "approval");
      } catch (err) {
        // Drop the slot: a later message must not be consumed as an answer nobody saw.
        cancelPendingAsk(state, key, new Error("[gateway] question not delivered"));
        pending.catch(() => undefined);
        throw err;
      }
      // Waiting for a person is legitimate inactivity: pause the guard, but keep the delivery
      // under it so a hung send is still caught.
      liveness.pause();
      try {
        return await pending;
      } finally {
        liveness.resume();
      }
    } finally {
      askKeys.delete(key);
    }
  };
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  try {
    stop = channel.startTyping?.(msg.user);
  } catch {
    // best-effort typing
  }
  try {
    // The loop never sees the raw channel; the channel approver (the phone = buttons).
    const channelApprove = channel.requestApproval?.bind(channel);
    const channelApprover: PreApprover | undefined = channelApprove
      ? async (req) => {
          onPhase("approval");
          // While a person decides, approval recovery owns the turn: no resume checkpoint.
          checkpoint?.disarm();
          try {
            const answer = await channelApprove(msg.user, req, signal, sessionId);
            if (answer === "once") onPhase("tool", req.recovery?.call.name ?? req.tool);
            return answer;
          } finally {
            checkpoint?.arm();
          }
        }
      : undefined;
    // The [msg:N] tag identifies the reply or reaction target. When the owner replies to an
    // earlier message, the turn carries that message's content inline so the model does not
    // depend on having it in context.
    const userHead = msg.messageId !== undefined ? `[msg:${msg.messageId}] ` : "";
    const quoted =
      msg.replyTo !== undefined && msg.replyContent !== undefined
        ? `[replying to #${msg.replyTo}]\n${msg.replyContent}\n[/replying]\n`
        : "";
    const attachedTask =
      msg.todo !== undefined
        ? `[attached task ${msg.todo.id}]\nTitle: ${msg.todo.title}${msg.todo.due !== undefined ? `\nDue: ${msg.todo.due}` : ""}\n[/attached task]\n`
        : "";
    const userText = `${userHead}${quoted}${attachedTask}${msg.text}`;
    const react = channel.react?.bind(channel);
    const reactFn = react !== undefined
      ? async (messageId: number, emoji: string) => {
          signal.throwIfAborted();
          await react(msg.user, messageId, emoji);
          if (metrics !== undefined && !signal.aborted) {
            metrics.delivered = true;
            metrics.reason = "delivered";
          }
        }
      : undefined;
    const ctx: LoopContext = {
      user: msg.user,
      signal,
      sessionId,
      onPhase,
      onActivity: () => liveness.touch(),
      setCallWaiting: (waiting) => {
        if (waiting) {
          if (nativeWaits++ === 0) liveness.pause();
        } else if (--nativeWaits === 0) {
          liveness.resume();
        }
      },
      ...(onProgress ? { onProgress } : {}),
      ...(msg.onTextDelta !== undefined ? { onTextDelta: msg.onTextDelta } : {}),
      ...(msg.onToolInputDelta !== undefined ? { onToolInputDelta: msg.onToolInputDelta } : {}),
      ...(msg.channel === "call" ? { call: true } : {}),
      ...(msg.voice ? { voice: msg.voice } : {}),
      deliver,
      deliverBubbles,
      ...(channel.showView !== undefined
        ? { showView: (view: { title: string; code: string; format: "html" | "svg" }) => channel.showView!({ ...view, sessionId }) }
        : {}),
      ask,
      watchCall: (inCall) => {
        slot(state, sessionId).inCall = inCall;
        checkpoint?.watchCall(inCall);
      },
      onMessages: appendTurn,
      afterClose,
      userMessageStored: userMessageStored && state.session !== undefined,
      storedUserText: msg.text,
      ...(metrics !== undefined ? { metrics } : {}),
      ...(channelApprover !== undefined ? { approver: channelApprover } : {}),
      ...(reactFn !== undefined ? { react: reactFn } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      ...(resume !== undefined && (resume.messages !== undefined || resume.calls.length > 0 || resume.delivery !== undefined || resume.inCall === true)
        ? {
            resume: {
              ...(resume.messages !== undefined ? { messages: resume.messages } : {}),
              calls: resume.calls,
              ...(resume.delivery !== undefined ? { delivery: resume.delivery } : {}),
              ...(resume.inCall === true ? { call: true } : {}),
            },
          }
        : {}),
    };
    // The approver travels in LoopContext, through the run scope: no process-global approver.
    if (beforeTurn !== undefined) {
      const messages = await waitForTurn(beforeTurn(ctx), signal);
      signal.throwIfAborted();
      collected.unshift(...messages);
      await waitForTurn(state.session?.recordTurn(collected, sessionId), signal);
    }
    signal.throwIfAborted();
    checkpoint?.start();
    onStarted();
    const output = await waitForTurn(state.handle(userText, ctx), signal);
    signal.throwIfAborted();
    if (metrics !== undefined && typeof output !== "string" && output.end !== undefined) {
      metrics.reason = output.end;
    }
    const response = typeof output === "string" ? output : output.text;
    const generated = typeof output === "string" ? undefined : output.messages;
    // A caller that never reported its batches still gets its turn stored here.
    if (!loopReported) {
      await waitForTurn(appendTurn(
        generated !== undefined && generated.length > 0
          ? generated
          : [{ role: "assistant", content: response } as TranscriptMessage],
      ), signal);
    }
    // Bubble kept up to date before completion.
    await waitForTurn(chain, signal);
    signal.throwIfAborted();
    const outgoing: Outgoing = { user: msg.user, channel: msg.channel, text: response, sessionId };
    // Content is private: nothing is delivered unless the turn ended with `send_message`.
    // Closing here finalizes a bubble the delivery path did not.
    await waitForTurn(channel.resetProgress?.(msg.user), signal);
    signal.throwIfAborted();
    // The close records the outcome; the messages were already stored.
    const end = typeof output === "string" ? undefined : output.end;
    await waitForTurn(traceEvent(state, "turn_end", `${msg.channel} ${msg.user}: ${end ?? metrics?.reason ?? "ok"}`), signal);
    await waitForTurn(traceEvent(state, "gateway:out", `${outgoing.channel} ${outgoing.user}: ${outgoing.text.slice(0, 200)}`), signal);
    signal.throwIfAborted();
    fireReview(state, collected, msg.user, sessionId, typeof output !== "string" ? output.outputTokens : undefined);
    return { outgoing, end };
  } finally {
    for (const key of askKeys) cancelPendingAsk(state, key, new Error("[gateway] turn ended"));
    try {
      stop?.();
    } catch {
      // best-effort typing
    }
    try {
      channel.stopTyping?.(msg.user);
    } catch {
      // best-effort typing
    }
  }
}
