import { mainMessages } from "./i18n";

export interface TrayState {
  working: boolean;
  unread: number;
  attention: number;
}

export function resolveTray(
  { working, unread, attention }: TrayState,
  language: "en" | "es" = "en",
) {
  const m = mainMessages(language);
  const count = Number.isFinite(unread) && unread > 0 ? Math.floor(unread) : 0;
  const needs = Number.isFinite(attention) && attention > 0 ? Math.floor(attention) : 0;
  const badge = Math.max(count, needs);
  const parts: string[] = [];
  if (needs) parts.push(m.trayActionNeeded);
  if (working) parts.push(m.trayWorking);
  if (count) {
    parts.push(m.trayUnread(count));
  }
  return {
    file: badge ? "dot.ico" : "normal.ico",
    overlay: badge ? `unread-${badge > 9 ? "many" : badge}.ico` : null,
    description: parts.join(" · "),
    progress: working ? 2 : -1,
  };
}
