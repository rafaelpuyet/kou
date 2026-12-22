import { log } from "../../logger.js";
import { readConversation } from "../../session/conversation.js";
import type { PushChannelContext } from "./context.js";
import { messageEvent } from "./messages.js";
import { sessionOf } from "./session.js";

export function seedHistory(ctx: PushChannelContext): void {
  const { dataDir } = ctx.opts;
  if (dataDir === undefined || !ctx.queue.empty) return;
  try {
    const sessionId = sessionOf(ctx, undefined);
    // Tools go back to history: they are part of what was seen in the channel. The app
    // groups them by turn in its card, so they do not break the thread.
    ctx.queue.seed(
      readConversation(dataDir, sessionId, 20000).map((entry) => {
        const at = Date.parse(entry.at) || 0;
        if (entry.kind === "progress")
          return { kind: "progress", sessionId, tool: entry.tool, detail: entry.detail ?? "", at };
        if (entry.kind === "user") return { ...entry, sessionId, at };
        return { ...messageEvent(ctx, { text: entry.text, media: entry.media ?? [], sessionId }), at };
      }),
    );
  } catch (err) {
    log.warn(`[push] could not seed history: ${String(err)}`);
  }
}

