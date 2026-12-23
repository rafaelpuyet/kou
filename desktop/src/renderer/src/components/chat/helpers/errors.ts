import type { AgentError } from "../../../api/models";
import type { MessageKey } from "../../../i18n";
import { errorBodyKey, errorTitleKeyOf } from "../../../lib/serverText";
import type { IconName } from "../../Icon";

export function errorTextKey(error: AgentError): MessageKey | null {
  return errorBodyKey(error.code);
}

export function errorTitleKey(error: AgentError): MessageKey {
  return errorTitleKeyOf(error.code);
}

export function errorIconName(error: AgentError): IconName {
  switch (errorTextKey(error)) {
    case "chat.errorTimeout":
      return "clock";
    case "chat.errorNetwork":
      return "wifiOff";
    case "chat.errorAuth":
      return "key";
    case "chat.errorRateLimit":
      return "gauge";
    case "chat.errorModel":
      return "cpu";
    case "chat.errorServer":
      return "server";
    default:
      return "alert";
  }
}

export function errorCanRetry(error: AgentError): boolean {
  return error.retryable || error.actions.some((action) => action.toLowerCase() === "retry");
}

export function errorShowsChangeModel(error: AgentError): boolean {
  return (
    error.actions.some((action) => action.toLowerCase() === "model") ||
    error.code.toLowerCase() === "model"
  );
}

export function approvalOptionKey(id: string): MessageKey | null {
  switch (id.toLowerCase()) {
    case "once":
    case "approve":
    case "allow":
    case "yes":
      return "chat.approvalApprove";
    case "always":
      return "chat.approvalAlways";
    case "no":
    case "deny":
    case "reject":
      return "chat.approvalDeny";
    default:
      return null;
  }
}

export function callOriginKey(kind: string): MessageKey {
  const value = kind.toLowerCase();
  if (value === "routine") return "chat.callOriginRoutine";
  if (value === "notification") return "chat.callOriginNotification";
  return "chat.callOriginKou";
}

