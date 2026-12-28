import type { MessageKey } from "../i18n";
import { toolsEn } from "../i18n/tools";

function named(key: string, fallback: string, t: (key: MessageKey) => string): string {
  return Object.hasOwn(toolsEn, key) ? t(key as keyof typeof toolsEn) : fallback;
}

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

/** A tool of the product in the person's words; an unknown one keeps its own name. */
export function toolDisplayName(tool: string, t: (key: MessageKey) => string): string {
  return named(`tool.name.${tool}`, tool, t);
}

export function toolActionName(action: string, t: (key: MessageKey) => string): string {
  return named(`tool.action.${action}`, action, t);
}

/** Tools whose step detail starts with the action; the others only show it when there is nothing else. */
const ACTION_FIRST: ReadonlySet<string> = new Set(["browser", "calendar", "gmail", "process_manage", "routine"]);

export function toolDetail(tool: string, detail: string, t: (key: MessageKey) => string): string {
  const [action = "", ...rest] = detail.split(" ");
  if (rest.length > 0 && !ACTION_FIRST.has(tool)) return detail;
  return Object.hasOwn(toolsEn, `tool.name.${tool}`) ? [toolActionName(action, t), ...rest].join(" ") : detail;
}

const TOOL_LABELS: Record<string, MessageKey> = {
  read: "chat.tool.read",
  write: "chat.tool.write",
  edit: "chat.tool.edit",
  bash: "chat.tool.bash",
  web_fetch: "chat.tool.webFetch",
  web_search: "chat.tool.webSearch",
  search_files: "chat.tool.searchFiles",
  search_history: "chat.tool.searchHistory",
  vision_analyze: "chat.tool.visionAnalyze",
  clarify: "chat.tool.clarify",
  routine: "chat.tool.routine",
  transcribe: "chat.tool.transcribe",
  process_manage: "chat.tool.processManage",
  browser: "chat.tool.browser",
  skill: "chat.tool.skill",
  delegate_task: "chat.tool.delegateTask",
  todo: "chat.tool.todo",
  send_message: "chat.tool.sendMessage",
  widget: "chat.tool.widget",
};

/** What a finished step did, as the chat tells it. */
export function toolLabel(tool: string, t: (key: MessageKey) => string): string {
  const key = TOOL_LABELS[tool];
  return key ? t(key) : toolDisplayName(tool, t);
}
