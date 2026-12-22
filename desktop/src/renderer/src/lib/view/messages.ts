import { MAX_VIEW_PROMPT_CHARS } from "./theme";

export const WIDGET_CHILD_SOURCE = "kou-widget";
export const WIDGET_PARENT_SOURCE = "kou-parent";

export type WidgetMessage =
  | { type: "ready" }
  | { type: "resize"; height: number }
  | { type: "prompt"; prompt: string }
  | { type: "open-url"; url: string }
  | { type: "error" };

/** Validates one message posted by a sandboxed widget iframe to its parent card. */
export function parseWidgetMessage(data: unknown): WidgetMessage | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  if (message["source"] !== WIDGET_CHILD_SOURCE) return null;
  switch (message["type"]) {
    case "ready":
      return { type: "ready" };
    case "resize": {
      const height = message["height"];
      return typeof height === "number" && Number.isFinite(height) && height > 0
        ? { type: "resize", height }
        : null;
    }
    case "prompt": {
      const prompt = typeof message["prompt"] === "string" ? message["prompt"].trim() : "";
      return prompt !== "" && prompt.length <= MAX_VIEW_PROMPT_CHARS ? { type: "prompt", prompt } : null;
    }
    case "open-url": {
      const url = typeof message["url"] === "string" ? message["url"].trim() : "";
      return /^https?:\/\//i.test(url) ? { type: "open-url", url } : null;
    }
    case "error":
      return { type: "error" };
    default:
      return null;
  }
}
