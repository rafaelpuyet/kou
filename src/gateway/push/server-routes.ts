import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { InstanceNameRequestSchema, TunnelPatchSchema } from "@kou/protocol";
import { writeFileAtomicSync } from "../../atomic.js";
import { MIN_ANDROID_VERSION_CODE } from "../../update/compat.js";
import { readViewMedia } from "../../view/media.js";
import { PRODUCT_VERSION } from "../../version.js";
import type { PushChannelContext } from "./context.js";
import { authorize, authorizeViewMedia, bearer, isHostAdminToken, issueTicket } from "./auth.js";
import { GOOGLE_UNAVAILABLE, html, json, readBody, readRequest } from "./http.js";
import { announcePairing, startTunnel, stopTunnel, tunnelStatus } from "./pairing.js";
import { saveRemoteAccess } from "./tunnel.js";

export async function handleHealth(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/health") {
    json(res, 200, {
      ok: true,
      version: PRODUCT_VERSION,
      minAndroidVersionCode: MIN_ANDROID_VERSION_CODE,
      instanceId: ctx.instanceId,
    });
    return true;
  }
  return false;
}

export async function handleGoogleCallback(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/integrations/google/callback") {
    const google = ctx.opts.google;
    if (google === undefined) {
      html(
        res,
        404,
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Google integration</title></head><body><h1>Google integration</h1><p>Google integration is not available on this server.</p></body></html>",
      );
      return true;
    }
    const result = await google.handleCallback(url.searchParams);
    html(res, result.status, result.html);
    return true;
  }
  return false;
}

export async function handleTicket(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/ticket") {
    if (!authorize(ctx, req)) {
      json(res, 401, { error: "unauthorized" });
      return true;
    }
    const body = JSON.parse((await readBody(req)) || "{}") as { scope?: unknown };
    const scope = typeof body.scope === "string" ? body.scope.trim() : "";
    if (scope !== "view-media" && scope !== "call-live" && scope !== "browser-live") {
      json(res, 400, { error: "invalid scope" });
      return true;
    }
    json(res, 200, { ticket: issueTicket(ctx, bearer(ctx, req), scope) });
    return true;
  }
  return false;
}

export async function handleViewMedia(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/view/media") {
    if (!authorizeViewMedia(ctx, req, url.searchParams)) {
      json(res, 401, { error: "unauthorized" });
      return true;
    }
    const result = readViewMedia(url.searchParams.get("path") ?? "");
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    res.writeHead(200, {
      "content-type": result.contentType,
      "content-length": String(result.bytes.length),
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
    res.end(result.bytes);
    return true;
  }
  return false;
}

export async function handleHostCommand(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const hostHeader = req.headers["x-kou-host-token"];
  const update = url.pathname === "/update" && (method === "GET" || method === "POST");
  if (hostHeader !== undefined && (update || (method === "POST" && url.pathname === "/devices/revoke"))) {
    if (!isHostAdminToken(ctx, hostHeader)) {
      json(res, 403, { error: "invalid host token" });
      return true;
    }
    if (update) return handleServerAuthed(ctx, req, res, url, method);
    const body = JSON.parse((await readBody(req)) || "{}") as { id?: unknown };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (id === "") {
      json(res, 400, { error: "missing device id" });
      return true;
    }
    const revoked = ctx.devices.revoke(id);
    if (revoked) await ctx.notify?.unregister(id);
    json(res, revoked ? 200 : 404, { ok: revoked });
    return true;
  }
  return false;
}

export async function handleGoogleAuthed(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/integrations/google") {
    json(res, 200, ctx.opts.google === undefined ? GOOGLE_UNAVAILABLE : await ctx.opts.google.status());
    return true;
  }

  if (method === "POST" && url.pathname === "/integrations/google/auth") {
    await readBody(req);
    const google = ctx.opts.google;
    if (google === undefined || !google.available) {
      json(res, 409, {
        error: "Google integration is not configured. Set GOOGLE_CLIENT_ID on the server.",
      });
      return true;
    }
    try {
      json(res, 200, { url: google.startAuth().url });
    } catch (err) {
      json(res, 409, {
        error: err instanceof Error ? err.message : "Google integration is not available.",
      });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/integrations/google/disconnect") {
    await readBody(req);
    const status =
      ctx.opts.google === undefined
        ? GOOGLE_UNAVAILABLE
        : await ctx.opts.google.disconnect();
    json(res, 200, status);
    return true;
  }
  return false;
}

export async function handleServerAuthed(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/update") {
    const status = ctx.opts.update
      ? await ctx.opts.update.status(url.searchParams.get("refresh") === "1")
      : {
          current: PRODUCT_VERSION,
          latest: null,
          available: false,
          canUpdate: false,
          state: "idle" as const,
        };
    json(res, 200, status);
    return true;
  }

  if (method === "POST" && url.pathname === "/update") {
    await readBody(req);
    if (ctx.opts.update === undefined) {
      json(res, 501, { error: "updates are not available on this instance" });
      return true;
    }
    try {
      const status = await ctx.opts.update.apply();
      json(res, 202, status);
    } catch (err) {
      json(res, 409, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/computer/status") {
    const status = ctx.opts.computer?.();
    json(res, 200, {
      active: status?.active === true,
      available: status?.available === true,
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/tunnel") {
    json(res, 200, tunnelStatus(ctx, ));
    return true;
  }

  if (method === "POST" && url.pathname === "/tunnel") {
    const body = await readRequest(req, res, TunnelPatchSchema);
    if (!body) return true;
    const { enabled } = body;
    if (ctx.opts.publicUrl !== undefined) {
      json(res, 409, { error: "A fixed public URL is configured; the tunnel cannot be toggled." });
      return true;
    }
    const { dataDir } = ctx.opts;
    if (enabled) {
      if (dataDir !== undefined) saveRemoteAccess(dataDir, true);
      startTunnel(ctx, );
    } else {
      stopTunnel(ctx, );
      if (dataDir !== undefined) saveRemoteAccess(dataDir, false);
      announcePairing(ctx, );
    }
    json(res, 200, tunnelStatus(ctx, ));
    return true;
  }

  if (method === "POST" && url.pathname === "/tunnel/code") {
    await readBody(req);
    announcePairing(ctx, );
    json(res, 200, tunnelStatus(ctx, ));
    return true;
  }

  if (method === "POST" && url.pathname === "/instance/name") {
    const body = await readRequest(req, res, InstanceNameRequestSchema);
    if (!body) return true;
    const name = body.name.trim();
    if (name.length === 0 || [...name].length > 60 || /[\r\n]/.test(name)) {
      json(res, 400, { error: "Enter a name between 1 and 60 characters." });
      return true;
    }
    if (ctx.opts.dataDir !== undefined) {
      const dir = join(ctx.opts.dataDir, "push");
      mkdirSync(dir, { recursive: true });
      writeFileAtomicSync(join(dir, "instance-name.txt"), name);
    }
    ctx.instanceName = name;
    json(res, 200, { name });
    return true;
  }
  return false;
}

