import type { MessageKey } from "../i18n";

const TOOL_DISPLAY_KEYS: Record<string, MessageKey> = {
  widget: "chat.tool.widget",
};

const SILENT_PROGRESS_TOOLS: ReadonlySet<string> = new Set(["clarify", "widget", "view"]);

/** Tools whose own chat card covers the result, so their progress row would duplicate it. */
export function isSilentToolProgress(tool: string): boolean {
  return SILENT_PROGRESS_TOOLS.has(tool);
}

export function toolDisplayName(tool: string, t: (key: MessageKey) => string): string {
  const key = TOOL_DISPLAY_KEYS[tool];
  return key ? t(key) : tool;
}
