import type { IncomingMessage, ServerResponse } from "node:http";
import { PairRequestSchema } from "@kou/protocol";
import { MAX_DEVICES } from "./devices.js";
import type { PushChannelContext } from "./context.js";
import { json, readRequest } from "./http.js";

export async function pair(ctx: PushChannelContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const now = Date.now();
  // The tunnel exposes its visitor address; direct callers fall back to the socket address.
  const forwarded = String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? "")
    .split(",")[0]
    ?.trim();
  const key = forwarded !== "" && forwarded !== undefined ? forwarded : (req.socket.remoteAddress ?? "unknown");
  const attempt = ctx.devices.consumePairAttempt(key, now);
  if (!attempt.allowed) {
    res.setHeader("retry-after", attempt.retryAfterSeconds);
    json(res, 429, { error: "Too many pairing attempts. Try again shortly." });
    return;
  }

  const body = await readRequest(req, res, PairRequestSchema);
  if (!body) return;
  const { code = "", name: deviceName = "phone", publicKey } = body;
  const paired = ctx.devices.redeem(code, deviceName, publicKey, Date.now(), MAX_DEVICES);
  if (paired === "already_linked") {
    json(res, 409, {
      error: "This phone is already linked to this server",
      code: "already_linked",
    });
    return;
  }
  if (paired === "full") {
    json(res, 409, {
      error: `There are already ${MAX_DEVICES} active devices: revoke one to pair another`,
      code: "full",
    });
    return;
  }
  if (paired === null) {
    json(res, 401, { error: "invalid or expired code" });
    return;
  }
  const name = ctx.instanceName;
  res.setHeader("cache-control", "no-store");
  json(res, 200, {
    token: paired.token,
    device: paired.device,
    server: ctx.publicUrl ?? null,
    ...(name ? { name } : {}),
    instanceId: ctx.instanceId,
  });
}

export async function handlePair(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/pair") {
    await pair(ctx, req, res);
    return true;
  }
  return false;
}
