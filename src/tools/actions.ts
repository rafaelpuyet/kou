// The actions each registered tool exposes to the per-action permission settings. Tools not
// listed here are one-operation tools: their rule applies to the whole call.
export const TOOL_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  memory: ["search", "list", "read", "write", "move", "delete"],
  manual: ["search", "list", "read", "write", "move", "delete"],
  routine: [
    "create", "list", "pause", "resume", "run", "delete", "edit",
    "log", "get_state", "clear_state", "repair_path", "undo_repair",
  ],
  todo: ["add", "list", "get", "update", "delete", "notify"],
  sessions: ["list", "create", "rename"],
  record: ["set_save", "set_list", "save", "get", "search", "link", "unlink"],
  browser: ["search", "open", "read", "ask", "find", "act", "tabs", "shot", "eval", "handoff"],
  codemode: ["list", "describe", "run"],
  widget: ["rules", "show"],
  vault: ["list", "fill"],
  process_manage: ["list", "poll", "log", "wait", "kill", "write", "submit", "close"],
  delegate_task: ["start", "send", "tail", "list", "finish"],
  skill: ["view", "list", "reset"],
  gmail: ["search", "read"],
  calendar: ["events"],
};

export function toolActions(name: string): string[] {
  return [...(TOOL_ACTIONS[name] ?? [])];
}
