import type { IncomingMessage, ServerResponse } from "node:http";
import { OfficialClientPatchSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { json, readRequest, unavailable } from "./http.js";

export async function handleClientRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const clients = ctx.opts.clients;
  if (method === "GET" && url.pathname === "/clients") {
    json(res, 200, { clients: await clients?.list() ?? [] });
    return true;
  }
  if (method === "GET" && url.pathname === "/clients/limits") {
    json(res, 200, { clients: await clients?.limits() ?? [] });
    return true;
  }
  const id = /^\/clients\/([a-z0-9-]+)$/.exec(url.pathname)?.[1];
  if (method !== "PUT" || id === undefined) return false;
  if (clients === undefined) return unavailable(res);
  const patch = await readRequest(req, res, OfficialClientPatchSchema);
  if (!patch) return true;
  const result = await clients.change(id, patch);
  if (result === undefined) json(res, 404, { error: "unknown client" });
  else json(res, "error" in result ? 400 : 200, result);
  return true;
}
