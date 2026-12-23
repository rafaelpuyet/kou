import type { MessageKey } from "../i18n";

const TOOL_DISPLAY_KEYS: Record<string, MessageKey> = {
  widget: "chat.tool.widget",
};

const SILENT_PROGRESS_TOOLS: ReadonlySet<string> = new Set(["clarify", "widget", "view"]);

/** Tools whose own chat card covers the result, so their progress row would duplicate it. */
export function isSilentToolProgress(tool: string): boolean {
  return SILENT_PROGRESS_TOOLS.has(tool);
}

/** What a turn is doing, in the same words as the phone. */
export function activityKey(phase: string | undefined, detail: string | undefined): MessageKey {
  switch (phase) {
    case "thinking": return "chat.statusThinking";
    case "retrying": return detail === "fallback" ? "chat.retryingFallback" : "chat.retryingPrimary";
    case "tool": return "chat.statusTool";
    case "subagent": return "chat.subagentActive";
    case "approval": return "chat.waitingApproval";
    case "delivering": return "chat.statusDelivering";
    default: return "chat.thinking";
  }
}

export function toolDisplayName(tool: string, t: (key: MessageKey) => string): string {
  const key = TOOL_DISPLAY_KEYS[tool];
  return key ? t(key) : tool;
}
