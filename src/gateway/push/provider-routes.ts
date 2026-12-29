import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CustomModelRequestSchema,
  KeyedProviderRemoveRequestSchema,
  KeyedProviderSchema,
  ProviderModelsRequestSchema,
  ProviderProbeRequestSchema,
  ProviderRemoveRequestSchema,
} from "@kou/protocol";
import { testAddress } from "../../llm/connectors/probe.js";
import { parseProviderAddress } from "../../llm/keyed-providers.js";
import { modelRefFor } from "../../llm/model-profiles.js";
import { fetchCatalogModels } from "../../llm/provider.js";
import type { PushChannelContext } from "./context.js";
import { isHostAdminToken } from "./auth.js";
import { attempt, json, readBody, readRequest, unavailable } from "./http.js";

/** Providers with a key typed by the person. Only the server's computer, which keeps the keys, may change them. */
export async function handleKeyedProviders(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (url.pathname !== "/providers/keyed" || (method !== "PUT" && method !== "DELETE")) return false;
  if (!isHostAdminToken(ctx, req.headers["x-kou-host-token"])) {
    json(res, 403, { error: "only the server host can change providers with their own key" });
    return true;
  }
  const { setKeyed, removeKeyed } = ctx.opts.providers ?? {};
  if (setKeyed === undefined || removeKeyed === undefined) return unavailable(res);
  if (method === "PUT") {
    const body = await readRequest(req, res, KeyedProviderSchema);
    if (!body) return true;
    return attempt(res, 400, () => { setKeyed(body); json(res, 200, { ok: true }); });
  }
  const body = await readRequest(req, res, KeyedProviderRemoveRequestSchema);
  if (!body) return true;
  return attempt(res, 400, () => { removeKeyed(body.provider); json(res, 200, { ok: true }); });
}

export async function handleProviderRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  // Removes kou's entry for a provider: the owner's files and other entries stay untouched.
  if (method === "DELETE" && url.pathname === "/providers") {
    const providers = ctx.opts.providers;
    if (providers === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const rawBody = await readBody(req);
    let body: unknown = Object.fromEntries(url.searchParams);
    if (rawBody.trim() !== "") {
      try {
        body = JSON.parse(rawBody);
      } catch {
        json(res, 400, { error: "Invalid JSON" });
        return true;
      }
    }
    const parsed = ProviderRemoveRequestSchema.safeParse(body);
    const provider = parsed.success ? parsed.data.name.trim() : "";
    if (provider === "") {
      json(res, 400, { error: "missing provider name" });
      return true;
    }
    try {
      await providers.remove(provider);
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (url.pathname === "/providers/custom-models" && (method === "POST" || method === "DELETE")) {
    const change = method === "POST" ? ctx.opts.providers?.addModel : ctx.opts.providers?.removeModel;
    if (change === undefined) return unavailable(res);
    const body = await readRequest(req, res, CustomModelRequestSchema);
    if (!body) return true;
    return attempt(res, 400, () => { change(body.provider, body.model); json(res, 200, { ok: true }); });
  }
  // The catalog of a custom address, before saving anything: with a compatible API one chooses
  // the model from the list that API publishes, instead of typing it from memory and finding
  // the error on the first message.
  if (method === "POST" && url.pathname === "/providers/models") {
    const body = await readRequest(req, res, ProviderModelsRequestSchema);
    if (!body) return true;
    const { apiKey = "", api = "openai-completions" } = body;
    const address = parseProviderAddress(body.baseURL?.trim() ?? "");
    if (address === null) {
      json(res, 400, { error: "the address is not valid" });
      return true;
    }
    const models = await fetchCatalogModels("custom", {
      catalog: { custom: { api, baseURL: address, apiKeyEnv: "KOU_CUSTOM_KEY" } },
      env: { KOU_CUSTOM_KEY: apiKey },
    });
    res.setHeader("cache-control", "no-store");
    json(res, 200, { models });
    return true;
  }
  // Asking the model before saving it: a saved model that does not answer is a chat that fails on
  // the first message, and that is better discovered here.
  if (method === "POST" && url.pathname === "/providers/probe") {
    const body = await readRequest(req, res, ProviderProbeRequestSchema);
    if (!body) return true;
    const { apiKey = "", api = "openai-completions" } = body;
    const model = body.model?.trim() ?? "";
    const provider = body.provider?.trim() ?? "";
    if (provider !== "" && model !== "") {
      const test = ctx.opts.providers?.test;
      if (test === undefined) return unavailable(res);
      res.setHeader("cache-control", "no-store");
      json(res, 200, await test(modelRefFor({ provider, model })));
      return true;
    }
    const address = parseProviderAddress(body.baseURL?.trim() ?? "");
    if (address === null) {
      json(res, 400, { ok: false, model, ms: 0, error: "the address is not valid" });
      return true;
    }
    if (model === "") {
      json(res, 400, { ok: false, model, ms: 0, error: "missing model" });
      return true;
    }
    const result = await testAddress({ baseURL: address, apiKey, model, api });
    res.setHeader("cache-control", "no-store");
    json(res, 200, result);
    return true;
  }
  if (method === "GET" && url.pathname === "/models") {
    const catalog = ctx.opts.catalog;
    const actual = ctx.opts.tuning?.read() ?? { model: "", reasoning: "" };
    if (catalog === undefined) {
      json(res, 200, { providers: [], levels: [], current: actual });
      return true;
    }
    try {
      const found = await catalog();
      json(res, 200, { ...found, current: actual });
    } catch {
      json(res, 200, { providers: [], levels: [], current: actual });
    }
    return true;
  }
  return false;
}
