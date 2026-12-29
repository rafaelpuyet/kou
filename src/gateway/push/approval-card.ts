import type { PushChannelContext } from "./context.js";
import type { PushApproval } from "./queue.js";

/** Past this the person decides on the call as it came. */
const DESIGN_MS = 45_000;

/** What the person sees of the call; undefined when it is not whole, because a design would hide the cut. */
function shownArgs(event: Pick<PushApproval, "details" | "preview" | "detailsShortened">): unknown {
  if (event.detailsShortened === true) return undefined;
  try {
    return JSON.parse(event.details ?? event.preview ?? "");
  } catch {
    return undefined;
  }
}

/** Saved passwords and cards have their own card, drawn by the app. */
export function canDraw(ctx: PushChannelContext, event: Parameters<typeof shownArgs>[0] & { tool?: string }): boolean {
  return ctx.opts.designer !== undefined && event.tool !== "vault" && shownArgs(event) !== undefined;
}

/** Draws the card while the request already waits, and always says when it is over. */
export async function drawApproval(ctx: PushChannelContext, event: PushApproval, about?: { name: string; description?: string }): Promise<void> {
  const args = shownArgs(event);
  const request = ctx.queue.lastUserText(event.sessionId);
  const design = args === undefined ? null : await ctx.opts.designer?.approval({
    tool: event.tool ?? "",
    ...about,
    args,
    ...(request !== undefined ? { request } : {}),
  }, AbortSignal.timeout(DESIGN_MS));
  const entry = ctx.approvals.get(event.requestId);
  if (entry === undefined) return;
  entry.designing = false;
  if (design != null) entry.card = design;
  ctx.queue.push({ kind: "approval-design", sessionId: event.sessionId, requestId: event.requestId, ...(design != null ? { card: design } : {}) });
}
