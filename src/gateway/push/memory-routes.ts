import type { IncomingMessage, ServerResponse } from "node:http";
import { MemoryPrepareRequestSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { attempt, json, readRequest, unavailable } from "./http.js";

export async function handleMemoryRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/memory/prepare") {
    const prepare = ctx.opts.memory?.prepare;
    if (prepare === undefined) return unavailable(res, "memory preparation");
    const body = await readRequest(req, res, MemoryPrepareRequestSchema, {});
    if (!body) return true;
    return attempt(res, 400, async () => json(res, 200, { ok: true, models: await prepare(body) }));
  }
  return false;
}
