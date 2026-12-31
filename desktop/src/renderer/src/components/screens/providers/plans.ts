import { ApiError } from "../../../api/client";
import type { OfficialClient } from "../../../api/models";
import type { Translate } from "../helpers";

export const PLAN_APPS = { claude: "Claude Code", chatgpt: "Codex", antigravity: "Antigravity", grok: "Grok Build" } as const;
const PLANS = { claude: "settings.planClaude", chatgpt: "settings.planChatgpt", antigravity: "settings.planAntigravity", grok: "settings.planGrok" } as const;
const NOTICES = { claude: "settings.planClaudeNotice", chatgpt: null, antigravity: "settings.planAntigravityNotice", grok: null } as const;

export function planName(id: OfficialClient["id"], t: Translate): string {
  return t(PLANS[id]);
}

/** What the person should know before Kou uses the plan. */
export function planNotice(id: OfficialClient["id"], t: Translate): string | null {
  const notice = NOTICES[id];
  return notice && t(notice);
}

/** What stops the plan from being used, or `null` when nothing does. */
export function planProblem(client: OfficialClient, t: Translate): string | null {
  if (client.installed && client.signedIn) return null;
  return t(client.installed ? "settings.planSignedOut" : "settings.planMissing", { app: PLAN_APPS[client.id] });
}

export function planFailure(caught: unknown, id: OfficialClient["id"], t: Translate): string {
  const reason = caught instanceof ApiError ? caught.message : "";
  if (reason === "not_installed") return t("settings.planMissing", { app: PLAN_APPS[id] });
  if (reason === "signed_out") return t("settings.planSignedOut", { app: PLAN_APPS[id] });
  return t(reason === "name_taken" ? "settings.planNameTaken" : "settings.planFailed");
}
