// The turn entry point: run scope, interventions and voice call driving.
import type { LoopContext, LoopResult } from "../../gateway/index.js";
import { VoiceChannel } from "../../gateway/call/channel-state.js";
import { defaultSessionId } from "../../session/index.js";
import type { AskRef } from "../../tools/ask-user.js";
import type { ReactRef, SendRef } from "../../tools/send-message.js";
import { withRunScope } from "../../tools/run-scope.js";
import type { ViewRef } from "../../tools/run-scope.js";
import { createRunTurn } from "./turn-run.js";
import { createTurnContext } from "./turn-context.js";
import type { TurnDeps } from "./turn-context.js";

export function createHandleTurn(deps: TurnDeps) {
  const { dataDir, computer, subagent = false } = deps;
  const context = createTurnContext(deps);
  const { resolveFor, compactAfterNotice } = context;
  const runTurn = createRunTurn(deps, context);

  const intervention = async (text: string, ctx: LoopContext): Promise<LoopResult> => {
    // A fresh SendRef per run, published through the async run scope: concurrent runs each keep
    // their own delivery target and used/silent flags.
    // What was spoken in a cut call is not the delivery of the turn that goes on in the chat.
    const delivery = ctx.resume?.call === true ? undefined : ctx.resume?.delivery;
    const runRef: SendRef = {
      used: delivery?.used ?? false,
      silent: delivery?.silent ?? false,
      ...(delivery?.attempted === true ? { attempted: true } : {}),
      ...(ctx.deliver !== undefined ? { fn: ctx.deliver } : {}),
      ...(ctx.deliverBubbles !== undefined ? { bubbles: ctx.deliverBubbles } : {}),
      ...(ctx.checkpoint !== undefined
        ? {
            onChange: () => {
              ctx.checkpoint?.delivery({
                used: runRef.used,
                silent: runRef.silent,
                attempted: runRef.attempted === true,
              });
            },
          }
        : {}),
    };
    // The question target travels the same way: `clarify` reads it from the scope.
    const askRef: AskRef = {
      ...(ctx.ask !== undefined ? { fn: ctx.ask } : {}),
    };
    const runViewRef: ViewRef = {
      ...(ctx.showView !== undefined ? { fn: ctx.showView } : {}),
    };
    const runReactRef: ReactRef = {
      ...(ctx.react !== undefined ? { fn: ctx.react } : {}),
    };
    const runSessionId = typeof ctx.sessionId === "string" && ctx.sessionId.trim() !== "" ? ctx.sessionId.trim() : undefined;
    const chatSessionId = typeof ctx.chatSessionId === "string" && ctx.chatSessionId.trim() !== ""
      ? ctx.chatSessionId.trim()
      : runSessionId ?? defaultSessionId(dataDir);
    const chosen = resolveFor(runSessionId ?? chatSessionId, ctx.profile);
    const computerTurn = computer?.beginTurn();
    const turnCapabilities = chosen.capabilities;
    const scope = {
      sendRef: runRef,
      voice: ctx.voice,
      ...(subagent ? { worker: true } : {}),
      askRef,
      setCallWaiting: ctx.setCallWaiting,
      reactRef: runReactRef,
      viewRef: runViewRef,
      ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      chatSessionId,
      ...(chosen.profile !== "" ? { modelProfile: chosen.profile } : {}),
      ...(turnCapabilities !== undefined ? { capabilities: { ...turnCapabilities } } : {}),
      ...(ctx.approver !== undefined ? { approver: ctx.approver } : {}),
      signal: ctx.signal,
      ...(computerTurn !== undefined ? { computerTurn } : {}),
    };
    try {
      return await withRunScope(scope, () => runTurn(text, ctx, runRef, chosen));
    } finally {
      if (computerTurn !== undefined) computer?.endTurn(computerTurn);
    }
  };
  const handleTurn = async (text: string, ctx: LoopContext): Promise<LoopResult> => {
    if (subagent || ctx.call) return intervention(text, ctx);
    const voice = ctx.voice ?? new VoiceChannel();
    voice.initiatorKind = ctx.voice ? "user" : "agent";
    ctx.watchCall?.(() => voice.connected);
    return voice.drive(text, ctx.signal, ctx.setCallWaiting, async (_text, signal, first, inputs) => {
      // The gateway already stored the message that opened the turn.
      const added = first ? inputs.slice(1) : inputs;
      if (added.length > 0) await ctx.onMessages?.(added.map((item) => ({ role: "user", ...item })));
      const input = inputs.at(-1)?.content ?? text;
      if (added.length > 0) ctx.checkpoint?.next?.(input);
      return intervention(input, {
        ...ctx, signal, voice, call: voice.live,
        storedUserText: added.length === 0 ? ctx.storedUserText : input,
        onMessages: (messages) => ctx.onMessages?.(voice.connected
          ? messages.map((m) => ({ ...m, name: "voice" })) : messages),
        // A change to a routine is a card of the chat, also during a call.
        onProgress: (event) => voice.connected && !event.outcome?.startsWith("routine-")
          ? voice.progress(event) : ctx.onProgress?.(event),
      });
    });
  };
  return Object.assign(handleTurn, { compactAfterNotice });
}
