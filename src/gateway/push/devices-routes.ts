import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DeviceKeyRequestSchema,
  DeviceRevokeRequestSchema,
  NotifyRegisterRequestSchema,
} from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { bearer } from "./auth.js";
import { json, readRequest } from "./http.js";

export async function handleDevicesRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/devices") {
    const own = ctx.devices.auth(bearer(ctx, req));
    json(res, 200, { devices: ctx.devices.list(), selfId: own?.id ?? null });
    return true;
  }

  if (method === "POST" && url.pathname === "/devices/key") {
    const body = await readRequest(req, res, DeviceKeyRequestSchema);
    if (!body) return true;
    const saved = ctx.devices.setPublicKey(bearer(ctx, req), body.publicKey);
    json(res, saved ? 200 : 400, {
      ok: saved,
      publicKey: ctx.notify?.publicKey ?? "",
      instanceId: ctx.notify?.relayId ?? "",
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/notify") {
    json(res, 200, {
      publicKey: ctx.notify?.publicKey ?? "",
      instanceId: ctx.notify?.relayId ?? "",
      relay: ctx.notify?.relay ?? "",
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/notify") {
    if (ctx.notify === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, NotifyRegisterRequestSchema);
    if (!body) return true;
    const saved = await ctx.notify.register(bearer(ctx, req), body.token ?? "", body.key);
    json(res, saved ? 200 : 400, {
      ok: saved,
      publicKey: ctx.notify?.publicKey ?? "",
      instanceId: ctx.notify?.relayId ?? "",
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/devices/revoke") {
    const body = await readRequest(req, res, DeviceRevokeRequestSchema);
    if (!body) return true;
    const own = ctx.devices.auth(bearer(ctx, req));
    if (own === null) {
      json(res, 401, { error: "unauthorized" });
      return true;
    }
    const id = body.id?.trim() || own.id;
    if (id !== own.id) {
      json(res, 403, { error: "Only the server host can revoke another device" });
      return true;
    }
    const revoked = ctx.devices.revoke(id);
    if (revoked) await ctx.notify?.unregister(id);
    json(res, revoked ? 200 : 404, { ok: revoked });
    return true;
  }
  return false;
}

