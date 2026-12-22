import type { ServerResponse } from "node:http";
import { LEGACY_SESSION_ID, SessionError } from "../../session/sessions.js";
import { json } from "./http.js";
import type { PushChannelContext } from "./context.js";
import type { PushEvent } from "./queue.js";

export function sessionOf(ctx: PushChannelContext, id?: string): string {
  const wanted = (id ?? "").trim();
  if (ctx.opts.resolveSession !== undefined) {
    return ctx.opts.resolveSession(wanted === "" ? undefined : wanted);
  }
  return wanted === "" ? LEGACY_SESSION_ID : wanted;
}

export function sessionForRoute(ctx: PushChannelContext, res: ServerResponse, raw: unknown): string | undefined {
  const id = typeof raw === "string" ? raw : undefined;
  try {
    return sessionOf(ctx, id);
  } catch (err) {
    if (err instanceof SessionError && err.code === "not_found") {
      json(res, 404, { error: "not_found" });
      return undefined;
    }
    throw err;
  }
}

export function inSession(_ctx: PushChannelContext, event: PushEvent, sessionId: string, defaultId: string): boolean {
  return (event.sessionId ?? defaultId) === sessionId;
}

