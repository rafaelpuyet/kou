import { ApiError } from "../api/client";
import { getBridge } from "../lib/bridge";
import { useAppStore } from "../store/app";
import { useSessionsStore } from "../store/sessions";
import { activeSessionId, keyOf, runtimes } from "./state";

/** Last event each session was reported read through, so an unchanged chat stays silent. */
const reported = new Map<string, string>();

/** True while the person has this chat in front of them. */
export function isViewing(instanceId: string, sessionId: string): boolean {
  const app = useAppStore.getState();
  return (
    app.screen === "app" &&
    app.view === "chat" &&
    app.activeId === instanceId &&
    activeSessionId(instanceId) === sessionId &&
    document.hasFocus() && !document.hidden &&
    !document.querySelector(".call-page, .record-page")
  );
}

/** Clears what is pending in a session, here and on every other device. */
export function markSessionRead(instanceId: string, sessionId: string): void {
  const key = keyOf(instanceId, sessionId);
  const count = useSessionsStore.getState().unread[key] ?? 0;
  if (count > 0) useSessionsStore.setState(({ arrived }) => ({ arrived: { ...arrived, [key]: count } }));
  dropUnread(instanceId, sessionId);
  const runtime = runtimes.get(instanceId);
  if (!runtime?.synced) return;
  const through = runtime.cursor;
  const mark = `${runtime.epoch}:${through}`;
  if (reported.get(key) === mark) return;
  reported.set(key, mark);
  void runtime.api.readSession(sessionId, through).catch((error: unknown) => {
    // An older server has no read marks; only a failed connection is worth another try.
    if (!(error instanceof ApiError) && reported.get(key) === mark) reported.delete(key);
  });
}

export function dropUnread(instanceId: string, sessionId: string): void {
  const store = useSessionsStore.getState();
  store.clearUnread(keyOf(instanceId, sessionId));
  const prefix = keyOf(instanceId, "");
  if (!Object.keys(useSessionsStore.getState().unread).some((key) => key.startsWith(prefix))) {
    useAppStore.getState().clearUnread(instanceId);
  }
  void getBridge()?.notifications.clear(instanceId, sessionId).catch(() => undefined);
}
