import type { PushEvent } from "../api/models";
import { resolveLocale, translate } from "../i18n";
import { getBridge } from "../lib/bridge";
import { playActionChime, playNotificationChime } from "../lib/sound";
import { useAppStore } from "../store/app";
import { applyServerEvents, groupEventsBySession } from "../store/chat";
import type { EventEffects } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { dropUnread, isViewing, markSessionRead } from "./read";
import { defaultSessionId, keyOf, sessionsOf, updateChatKey } from "./state";
import type { Runtime } from "./state";

export function instanceName(instanceId: string): string {
  return useAppStore.getState().instances.find((item) => item.id === instanceId)?.name ?? "Kou";
}

export function notificationLocale(): "en" | "es" {
  const state = useAppStore.getState();
  const system =
    state.info?.locale ?? (typeof navigator !== "undefined" ? navigator.language : "en");
  return resolveLocale(state.prefs.language, system);
}

export function notifyFromEffect(
  instanceId: string,
  sessionId: string,
  effect: { kind: string; text: string; action?: boolean },
): void {
  const enabled = useAppStore.getState().prefs.notifications;
  const kou = getBridge();
  const title = instanceName(instanceId);
  const body = effect.text.slice(0, 180);
  if (!effect.action) {
    if (!enabled) return;
    playNotificationChime();
    if (!kou || (document.hasFocus() && !document.hidden)) return;
    void kou.notifications
      .show({ title, body, instanceId, sessionId })
      .catch(() => undefined);
    return;
  }
  // Action requests always announce themselves, even while the window is focused: the turn is
  // paused until the person answers.
  const label = translate(notificationLocale(), "action.needed");
  if (enabled) {
    playActionChime();
    if (kou) {
      void kou.notifications
        .show({ title: `${title} · ${label}`, body, instanceId, sessionId })
        .catch(() => undefined);
    }
  }
}

const HISTORY_KINDS = new Set([
  "user", "message", "notice", "error", "progress", "call", "question", "handoff", "view",
]);

/** A session's history can be newer than the shared poll cursor, which then repeats its events. */
function inHistory(event: PushEvent, cursor: number): boolean {
  return event.id <= cursor && HISTORY_KINDS.has(event.kind);
}

export function routeEvents(runtime: Runtime, events: PushEvent[]): void {
  const { instanceId } = runtime;
  const known = new Set(sessionsOf(instanceId).map((session) => session.id));
  if (events.some((event) => event.kind === "sessions-changed" || (event.sessionId && !known.has(event.sessionId)))) {
    runtime.staleList = true;
  }
  const chatEvents = events.filter((event) => event.kind !== "sessions-changed");
  if (chatEvents.length === 0) return;
  const fallback = defaultSessionId(instanceId);
  if (!fallback) return;
  const groups = groupEventsBySession(chatEvents, fallback);
  for (const [sid, group] of groups) {
    const key = keyOf(instanceId, sid);
    let effects: EventEffects[] = [];
    updateChatKey(key, (current) => {
      const sameEpoch = current.epoch === runtime.epoch;
      const applied = applyServerEvents(
        current,
        sameEpoch ? group.filter((event) => !inHistory(event, current.cursor)) : group,
      );
      effects = applied.effects;
      const loaded = runtime.loaded.has(key);
      return {
        ...applied.chat,
        cursor: sameEpoch ? Math.max(current.cursor, runtime.cursor) : runtime.cursor,
        epoch: runtime.epoch ?? current.epoch,
        status: loaded ? "ready" : current.status,
        error: loaded ? null : current.error,
      };
    });
    const notices = effects.flatMap((effect) => (effect.notify ? [effect.notify] : []));
    if (notices.length) {
      const app = useAppStore.getState();
      if (isViewing(instanceId, sid)) {
        markSessionRead(instanceId, sid);
      } else {
        useSessionsStore.getState().markUnread(key, notices.length);
        if (app.activeId !== instanceId || document.hidden) app.markUnread(instanceId);
      }
      for (const notice of notices) {
        if (
          notice.action ||
          notice.kind === "message" ||
          notice.kind === "view" ||
          notice.text.trim()
        ) {
          notifyFromEffect(instanceId, sid, notice);
        }
      }
    }
    const through = group.filter((event) => event.kind === "read").at(-1)?.through ?? 0;
    if (through > 0) {
      dropUnread(instanceId, sid);
      const later = group.filter((event) => event.id > through && (event.kind === "message" || event.kind === "view"));
      if (later.length > 0 && !isViewing(instanceId, sid)) useSessionsStore.getState().markUnread(key, later.length);
    }
  }
}

