import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated } from "./context/context.js";
import type { ToolContext } from "./context/context.js";
import { CALL_STARTED } from "../gateway/call/call-mode.js";
import { currentRunScope } from "./run-scope.js";

const InputSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  context: z.string().max(2000).optional(),
});

export type StartCall = (reason: string, context: string | undefined, initiator: string, signal?: AbortSignal, owner?: import("../gateway/call/live.js").CallOwner, chatSessionId?: string) =>
  Promise<{ id?: string; answered: boolean; reason?: string }>;

export function createCallTool(ctx: ToolContext, start: StartCall): Tool {
  return tool({
    description:
      "Starts a voice call to the user inside the app. All devices ring; the first to answer keeps the call. " +
      "If no answer within 30s, returns { answered: false } and the agent proceeds with other tools. " +
      "Use it when the user asks for a call, or for real urgency: the reason must justify interrupting them. " +
      "Workers may call only when the situation cannot wait for the base agent. " +
      "Answering opens voice in your current session. Speak first via send_message, which ends this turn. " +
      "Speech starts a new turn. Hangup leaves your work running. Do not call again just because the channel closed.",
    inputSchema: zodSchema(InputSchema),
    execute: (input: z.infer<typeof InputSchema>, options) =>
      gated("call", ctx, input, async () => {
        const args = InputSchema.safeParse(input);
        if (!args.success) return { answered: false, reason: "A call needs a reason." };
        const scope = currentRunScope();
        if (scope?.voice?.closed) return { answered: false, reason: "The call just ended. Continue in the chat." };
        if (scope?.voice?.connected || scope?.sessionId?.startsWith("call-")) return { answered: false, reason: "An in-app call is already open." };
        scope?.setCallWaiting?.(true);
        try {
          const initiator = scope?.routineName ?? (scope?.worker === true || scope?.nonInteractive === true ? "worker" : "agent");
          const voice = scope?.voice;
          const answered = voice?.waitForAnswer();
          const invite = start(args.data.reason, args.data.context, initiator, options?.abortSignal ?? scope?.signal, voice, scope?.chatSessionId);
          if (!answered) return await invite;
          return await Promise.race([invite, answered.then(() => ({
            answered: true, id: voice?.callId, channel: "voice", instruction: `The person answered. Speak first now: say why you called. ${CALL_STARTED}`,
          }))]);
        } finally {
          scope?.setCallWaiting?.(false);
        }
      }),
  });
}
