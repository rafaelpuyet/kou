import type { IncomingMessage, ServerResponse } from "node:http";
import { SetRoutineProfileRequestSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { json, readRequest } from "./http.js";
import { profileIdFor } from "./live-config.js";

export async function handleRoutineRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/routines") {
    const routines = ctx.opts.routines === undefined ? [] : await ctx.opts.routines();
    json(res, 200, { routines });
    return true;
  }
  if (method === "POST" && url.pathname === "/routines/profile") {
    const { routines, setRoutineProfile } = ctx.opts;
    if (routines === undefined || setRoutineProfile === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, SetRoutineProfileRequestSchema);
    if (!body) return true;
    const profile = profileIdFor(ctx, body.profile);
    if (profile === undefined) json(res, 400, { error: "unknown_model_profile" });
    else if (!(await setRoutineProfile(body.id, profile))) json(res, 404, { error: "routine_not_found" });
    else json(res, 200, { routines: await routines() });
    return true;
  }
  return false;
}
