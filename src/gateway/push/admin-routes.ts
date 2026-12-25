import type { IncomingMessage, ServerResponse } from "node:http";
import { McpAccessRequestSchema } from "@kou/protocol";
import { McpManifestError } from "../../mcp/manifest.js";
import type { PushChannelContext } from "./context.js";
import { attempt, json, readJson, readRequest, unavailable } from "./http.js";
import {
  applyDecisionModelPatch,
  applyModelProfilesPatch,
  applyPermissionsPatch,
  decisionModelSnapshot,
  modelProfilesSnapshot,
  permissionsSnapshot,
} from "./live-config.js";

function mcpStatus(err: unknown): number {
  return err instanceof McpManifestError ? err.status : 400;
}

export async function handleAdminRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const { mcp, usage, settings, permissions, modelProfiles, decisionModel } = ctx.opts;
  if (method === "GET" && url.pathname === "/inventory" && ctx.opts.inventory) {
    json(res, 200, { plugins: [], ...ctx.opts.inventory() });
    return true;
  }

  if (method === "GET" && url.pathname === "/mcp") {
    if (mcp === undefined) return unavailable(res, "MCP");
    json(res, 200, { servers: await mcp.list() });
    return true;
  }

  if (method === "POST" && url.pathname === "/mcp") {
    if (mcp === undefined) return unavailable(res, "MCP");
    const body = await readJson(req, res);
    if (body === undefined) return true;
    return attempt(res, mcpStatus, async () => {
      await mcp.add(body);
      json(res, 200, { ok: true });
    });
  }

  if (method === "DELETE" && url.pathname === "/mcp") {
    if (mcp === undefined) return unavailable(res, "MCP");
    const body = await readJson(req, res);
    if (body === undefined) return true;
    const name =
      typeof body === "object" && body !== null && !Array.isArray(body) && "name" in body
        ? body.name
        : (url.searchParams.get("name") ?? undefined);
    return attempt(res, mcpStatus, async () => {
      await mcp.remove(name);
      json(res, 200, { ok: true });
    });
  }

  if (method === "POST" && url.pathname === "/mcp/access") {
    if (mcp === undefined) return unavailable(res, "MCP");
    const body = await readRequest(req, res, McpAccessRequestSchema);
    if (!body) return true;
    return attempt(res, mcpStatus, async () => {
      await mcp.setAccess(body.name, body.kouAccess);
      json(res, 200, { ok: true });
    });
  }

  if (method === "POST" && url.pathname === "/mcp/reload") {
    if (mcp === undefined) return unavailable(res, "MCP");
    return attempt(res, mcpStatus, async () => {
      await mcp.reload();
      json(res, 200, { servers: await mcp.list() });
    });
  }

  if (method === "GET" && url.pathname === "/usage") {
    if (usage === undefined) return unavailable(res);
    const raw = (url.searchParams.get("days") ?? "").trim();
    const days = Number(raw);
    if (!/^\d*$/.test(raw) || ![0, 7, 30].includes(days)) {
      json(res, 400, { error: "days must be 7, 30 or 0" });
      return true;
    }
    json(res, 200, await usage(days));
    return true;
  }

  if (method === "GET" && url.pathname === "/settings") {
    json(res, 200, settings === undefined ? {} : settings.read());
    return true;
  }

  if (method === "POST" && url.pathname === "/settings") {
    if (settings === undefined) return unavailable(res);
    const patch = await readJson(req, res);
    if (patch === undefined) return true;
    return attempt(res, 400, () => json(res, 200, settings.apply(patch)));
  }

  if (method === "GET" && url.pathname === "/permissions") {
    if (permissions === undefined) return unavailable(res);
    json(res, 200, permissionsSnapshot(permissions));
    return true;
  }

  if (method === "POST" && url.pathname === "/permissions") {
    if (permissions === undefined) return unavailable(res);
    const body = await readJson(req, res);
    if (body === undefined) return true;
    return attempt(res, 400, () => json(res, 200, applyPermissionsPatch(body, permissions)));
  }

  if (method === "GET" && url.pathname === "/model-profiles") {
    if (modelProfiles === undefined) return unavailable(res);
    json(res, 200, modelProfilesSnapshot(modelProfiles.list()));
    return true;
  }

  if (method === "POST" && url.pathname === "/model-profiles") {
    if (modelProfiles === undefined) return unavailable(res);
    const body = await readJson(req, res);
    if (body === undefined) return true;
    return attempt(res, 400, async () =>
      json(res, 200, await applyModelProfilesPatch(body, modelProfiles)),
    );
  }

  if (method === "GET" && url.pathname === "/decision-model") {
    if (decisionModel === undefined) return unavailable(res);
    json(res, 200, decisionModelSnapshot(decisionModel.read()));
    return true;
  }

  if (method === "POST" && url.pathname === "/decision-model") {
    if (decisionModel === undefined) return unavailable(res);
    const body = await readJson(req, res);
    if (body === undefined) return true;
    return attempt(res, 400, () => json(res, 200, applyDecisionModelPatch(body, decisionModel)));
  }
  return false;
}
