import type { AppInfo, InstanceRecord, MainEvent, Prefs } from "../../../shared/types";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } from "../../../shared/shortcut";

export function getBridge() {
  return window.kou;
}

export function subscribeMainEvents(listener: (event: MainEvent) => void): () => void {
  const kou = window.kou;
  if (!kou) return () => undefined;
  return kou.onEvent(listener);
}

export const defaultPrefs: Prefs = {
  theme: "system",
  language: "system",
  closeToTray: true,
  notifications: true,
  startAtLogin: true,
  hostEnabled: true,
  captureShortcut: DEFAULT_CAPTURE_SHORTCUT,
  dictationShortcut: DEFAULT_DICTATION_SHORTCUT,
};

export type AppInfoShape = AppInfo;
export type InstanceShape = InstanceRecord;
