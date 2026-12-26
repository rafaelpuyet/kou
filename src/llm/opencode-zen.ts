import { PRODUCT_VERSION } from "../version.js";

/** User-Agent for catalog requests to Zen, which publishes its model list to any client. */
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

/** Whether the service publishes a model at no price; the name does not decide it. */
export function isFreeModel(baseURL: string, model: Record<string, unknown>): boolean {
  if (opencodeService(baseURL) !== "zen") return false;
  const text = (model["cost"] as { text?: { input?: unknown; output?: unknown } } | undefined)?.text;
  return price(text?.input) === 0 && price(text?.output) === 0;
}

/** The rows of a published model list that can be used from here: Zen lists every kind of model
 *  together, and only chat ones answer a conversation; other services mark the ones they hide. */
export function servedModels(baseURL: string, rows: unknown[]): unknown[] {
  if (opencodeService(baseURL) !== "zen") {
    return rows.filter((row) => (row as { visibility?: string } | null)?.visibility !== "hide");
  }
  return rows.filter((row) => [undefined, "chat"].includes((row as { type?: string } | null)?.type));
}

/** Rows a provider publishes as decision models for the `systemone` endpoint. */
export function decisionRows(rows: unknown[]): unknown[] {
  return rows.filter((row) => (row as { type?: string } | null)?.type === "decision");
}
