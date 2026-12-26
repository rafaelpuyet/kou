import type { IncomingMessage, ServerResponse } from "node:http";
import { SetupFinishRequestSchema, SetupMessageRequestSchema } from "@kou/protocol";
import { classifyTurnError } from "../turn-error.js";
import type { PushChannelContext } from "./context.js";
import { json, readRequest, unavailable } from "./http.js";
import { sessionsChanged } from "./messages.js";

export async function handleSetupRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (url.pathname !== "/setup" && !url.pathname.startsWith("/setup/")) return false;
  const setup = ctx.opts.setup;
  if (setup === undefined) return unavailable(res, "setup");
  if (method === "GET" && url.pathname === "/setup") {
    json(res, 200, await setup.state());
    return true;
  }
  if (method === "POST" && url.pathname === "/setup/message") {
    const body = await readRequest(req, res, SetupMessageRequestSchema);
    if (!body) return true;
    if ((await setup.state()).step !== "sessions") {
      json(res, 409, { error: "not_ready" });
      return true;
    }
    try {
      if (await setup.message(body.text)) json(res, 200, await setup.state());
      else json(res, 409, { error: "busy" });
    } catch (err) {
      const { code, message, retryable, actions } = classifyTurnError(err);
      json(res, 502, { error: message, code, retryable, actions });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/setup/finish") {
    const body = await readRequest(req, res, SetupFinishRequestSchema, {});
    if (!body) return true;
    const sessions = await setup.finish(body.sessions ?? []);
    await ctx.opts.onSessionsChanged?.();
    sessionsChanged(ctx);
    json(res, 200, { state: await setup.state(), sessions });
    return true;
  }
  return false;
}
