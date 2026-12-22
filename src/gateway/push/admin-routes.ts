import type { IncomingMessage, ServerResponse } from "node:http";
import { McpManifestError } from "../../mcp/manifest.js";
import type { PushChannelContext } from "./context.js";
import { json, readBody } from "./http.js";
import {
  applyModelProfilesPatch,
  applyPermissionsPatch,
  modelProfilesSnapshot,
  permissionsSnapshot,
} from "./live-config.js";

export async function handleAdminRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/inventory" && ctx.opts.inventory) {
    json(res, 200, { plugins: [], ...ctx.opts.inventory() });
    return true;
  }

  if (method === "GET" && url.pathname === "/mcp") {
    const mcp = ctx.opts.mcp;
    if (mcp === undefined) {
      json(res, 404, { error: "MCP is not available on this instance" });
      return true;
    }
    json(res, 200, { servers: await mcp.list() });
    return true;
  }

  if (method === "POST" && url.pathname === "/mcp") {
    const mcp = ctx.opts.mcp;
    if (mcp === undefined) {
      json(res, 404, { error: "MCP is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    try {
      await mcp.add(body);
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, err instanceof McpManifestError ? err.status : 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === "DELETE" && url.pathname === "/mcp") {
    const mcp = ctx.opts.mcp;
    if (mcp === undefined) {
      json(res, 404, { error: "MCP is not available on this instance" });
      return true;
    }
    let name: unknown = url.searchParams.get("name") ?? undefined;
    const rawBody = await readBody(req);
    if (rawBody.trim() !== "") {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        json(res, 400, { error: "Invalid JSON" });
        return true;
      }
      if (typeof body === "object" && body !== null && !Array.isArray(body) && "name" in body) {
        name = (body as { name?: unknown }).name;
      }
    }
    try {
      await mcp.remove(name);
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, err instanceof McpManifestError ? err.status : 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/mcp/access") {
    const mcp = ctx.opts.mcp;
    if (mcp === undefined) {
      json(res, 404, { error: "MCP is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { name?: unknown; kouAccess?: unknown };
    try {
      await mcp.setAccess(record.name, record.kouAccess);
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, err instanceof McpManifestError ? err.status : 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/mcp/reload") {
    const mcp = ctx.opts.mcp;
    if (mcp === undefined) {
      json(res, 404, { error: "MCP is not available on this instance" });
      return true;
    }
    try {
      await mcp.reload();
      json(res, 200, { servers: await mcp.list() });
    } catch (err) {
      json(res, err instanceof McpManifestError ? err.status : 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/usage") {
    const usage = ctx.opts.usage;
    if (usage === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const raw = (url.searchParams.get("days") ?? "").trim();
    let days = 0;
    if (raw !== "") {
      if (!/^\d+$/.test(raw)) {
        json(res, 400, { error: "days must be 7, 30 or 0" });
        return true;
      }
      days = Number(raw);
      if (days !== 0 && days !== 7 && days !== 30) {
        json(res, 400, { error: "days must be 7, 30 or 0" });
        return true;
      }
    }
    json(res, 200, await usage(days));
    return true;
  }

  if (method === "GET" && url.pathname === "/settings") {
    const settings = ctx.opts.settings;
    json(res, 200, settings === undefined ? {} : settings.read());
    return true;
  }

  if (method === "POST" && url.pathname === "/settings") {
    const settings = ctx.opts.settings;
    if (settings === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    let patch: unknown;
    try {
      patch = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    try {
      // The reason is returned as is: whoever asks is looking at the screen, and "400" only
      // does not say which setting is extra.
      json(res, 200, settings.apply(patch));
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/permissions") {
    const permissions = ctx.opts.permissions;
    if (permissions === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    json(res, 200, permissionsSnapshot(permissions));
    return true;
  }

  if (method === "POST" && url.pathname === "/permissions") {
    const permissions = ctx.opts.permissions;
    if (permissions === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    try {
      json(res, 200, applyPermissionsPatch(body, permissions));
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/model-profiles") {
    const modelProfiles = ctx.opts.modelProfiles;
    if (modelProfiles === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    json(res, 200, modelProfilesSnapshot(modelProfiles.list()));
    return true;
  }

  if (method === "POST" && url.pathname === "/model-profiles") {
    const modelProfiles = ctx.opts.modelProfiles;
    if (modelProfiles === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    try {
      json(res, 200, await applyModelProfilesPatch(body, modelProfiles));
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}

