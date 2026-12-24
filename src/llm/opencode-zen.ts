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

/** Whether the service publishes a model at no price; the name does not decide it. */
export function isFreeModel(baseURL: string, model: Record<string, unknown>): boolean {
  if (opencodeService(baseURL) !== "zen") return false;
  const text = (model["cost"] as { text?: { input?: unknown; output?: unknown } } | undefined)?.text;
  return price(text?.input) === 0 && price(text?.output) === 0;
}

/** The rows of a published model list that can be used from here: Zen lists every kind of model
 *  together, and only chat ones answer a conversation. */
export function servedModels(baseURL: string, rows: unknown[]): unknown[] {
  if (opencodeService(baseURL) !== "zen") return rows;
  return rows.filter((row) => [undefined, "chat"].includes((row as { type?: string } | null)?.type));
}

/** OpenCode refuses its free models outside its own client with a 429 that waiting does not fix:
 *  as a 400 it is not retried, and the turn can say why. */
export async function explainRefusal(response: Response): Promise<Response> {
  if (response.status !== 429 || !(await response.clone().text()).includes("FreeUsageLimitError")) return response;
  return Response.json({ error: { message: "OpenCode refused this free model", type: "free_model_refused" } }, { status: 400 });
}
