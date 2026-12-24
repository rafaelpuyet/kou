import { PRODUCT_VERSION } from "../version.js";

/** Zen charges per request and answers any client that says who it is. */
export const ZEN_USER_AGENT = `kou/${PRODUCT_VERSION}`;

/** Which OpenCode service an address belongs to: the Go subscription has its own path, the rest is Zen. */
export function opencodeService(baseURL: string): "go" | "zen" | undefined {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "opencode.ai" && !host.endsWith(".opencode.ai")) return undefined;
  return url.pathname.split("/").includes("go") ? "go" : "zen";
}

function price(side: unknown): unknown {
  return (side as { price?: unknown } | undefined)?.price;
}

function isFree(model: Record<string, unknown>): boolean {
  const text = (model["cost"] as { text?: { input?: unknown; output?: unknown } } | undefined)?.text;
  return price(text?.input) === 0 && price(text?.output) === 0;
}

/** Zen lists every kind of model together, and only chat ones answer a conversation. */
function zenServes(model: Record<string, unknown>): boolean {
  const chat = model["type"] === undefined || model["type"] === "chat";
  // OpenCode answers its free models only to its own client. Drop this condition if that changes.
  return chat && !isFree(model);
}

/** The rows of a published model list that can be used from here. */
export function servedModels(baseURL: string, rows: unknown[]): unknown[] {
  if (opencodeService(baseURL) !== "zen") return rows;
  return rows.filter((row) => typeof row === "object" && row !== null && zenServes(row as Record<string, unknown>));
}
