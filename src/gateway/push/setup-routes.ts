import type { IncomingMessage, ServerResponse } from "node:http";
import { SetupFinishRequestSchema } from "@kou/protocol";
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
