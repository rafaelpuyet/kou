import type { IncomingMessage, ServerResponse } from "node:http";
import { ConnectorImportRequestSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { json, readRequest } from "./http.js";

export async function handleConnectorRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/connectors") {
    const connectors = ctx.opts.connectors;
    if (connectors === undefined) {
      json(res, 200, { connectors: [] });
      return true;
    }
    // Without `detect=1` only what is read is declared: that is consent, and it does not touch disk.
    if (url.searchParams.get("detect") !== "1") {
      json(res, 200, { connectors: connectors.declare() });
      return true;
    }
    try {
      json(res, 200, { connectors: await connectors.detect() });
    } catch {
      json(res, 200, { connectors: [] });
    }
    return true;
  }
  // The imported credential stays on the server: only nonsecret provider metadata travels back.
  if (method === "POST" && url.pathname === "/connectors/import") {
    const connectors = ctx.opts.connectors;
    if (connectors === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, ConnectorImportRequestSchema);
    if (!body) return true;
    const { connector, source } = body;
    if (connector === "" || source === "") {
      json(res, 400, { error: "missing connector or source" });
      return true;
    }
    try {
      const credential = await connectors.extract(connector, source);
      // The account is already linked: a failed check is reported and does not undo it.
      const test = await connectors.test?.(credential).catch(() => ({ ok: false, model: "", ms: 0 }));
      res.setHeader("cache-control", "no-store");
      json(res, 200, {
        provider: credential.provider,
        baseURL: credential.baseURL,
        api: credential.api,
        apiKeyEnv: credential.apiKeyEnv,
        apiKey: "",
        models: credential.models,
        ...(test === undefined
          ? {}
          : {
              test: {
                ok: test.ok,
                model: test.model,
                ms: test.ms,
                ...(test.ok ? {} : { error: "test_failed" }),
              },
            }),
      });
    } catch {
      json(res, 400, { error: "import_failed" });
    }
    return true;
  }
  return false;
}
