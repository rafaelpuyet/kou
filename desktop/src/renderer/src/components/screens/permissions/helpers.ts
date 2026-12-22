import type { McpAccess } from "../../../../../shared/types";
import type { PermissionRuleState, PermissionTool, PermissionToolPatch } from "../../../api/models";

export const RULE_OPTIONS: PermissionRuleState[] = ["auto", "ask", "deny"];

export function parseAccess(value: McpAccess | null | undefined): McpAccess {
  const tools: McpAccess["tools"] = {};
  if (value?.tools && typeof value.tools === "object") {
    for (const [key, rule] of Object.entries(value.tools)) {
      if (rule === "ask" || rule === "deny") tools[key] = rule;
    }
  }
  return { readOnly: value?.readOnly === true, ask: value?.ask === true, tools };
}

export function ruleLabelKey(rule: PermissionRuleState) {
  if (rule === "ask") return "settings.permissionAsk" as const;
  if (rule === "deny") return "settings.permissionBlock" as const;
  return "settings.permissionAllow" as const;
}

export function rulePatch(tool: PermissionTool, action: string | null, state: PermissionRuleState): {
  patch: PermissionToolPatch;
  next: PermissionTool;
} {
  if (action === null) {
    return {
      patch: state === "auto" ? null : state,
      next: { ...tool, default: state, rules: {} },
    };
  }
  const rules = { ...tool.rules };
  if (state === "auto") {
    if (tool.default === "auto") delete rules[action];
    else rules[action] = "auto";
  } else {
    rules[action] = state;
  }
  const explicit: Record<string, PermissionRuleState> = {};
  if (tool.default !== "auto") explicit["*"] = tool.default;
  for (const [key, value] of Object.entries(rules)) explicit[key] = value;
  const hasNonAuto = Object.values(explicit).some((value) => value !== "auto");
  let patch: PermissionToolPatch;
  if (!hasNonAuto) {
    patch = null;
  } else {
    if (explicit["*"] === undefined) {
      for (const key of Object.keys(explicit)) {
        if (explicit[key] === "auto") delete explicit[key];
      }
    }
    patch = explicit;
  }
  return { patch, next: { ...tool, rules } };
}
