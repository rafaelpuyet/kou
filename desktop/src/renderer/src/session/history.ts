import { ApiError } from "../api/client";
import { translateNow } from "../i18n";
import type { HistoryPage, Session } from "../api/models";
import { useAppStore } from "../store/app";
import { chatFromHistoryPage, prependHistoryPage, useChatStore } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { apiFor } from "./actions";
import { clearLocalOutbox, flushOutbox } from "./outbox";
import { startSession } from "./runtime";
import { activeSessionId, chatOf, keyOf, persistDrafts, rejectCallbacksForSession, runtimes, sessionsOf, targetSessionId, updateChat, updateChatKey } from "./state";
import type { Runtime } from "./state";

export async function refreshSessionHistory(
  runtime: Runtime,
  sessionId: string,
  signal: AbortSignal,
): Promise<HistoryPage> {
  const key = keyOf(runtime.instanceId, sessionId);
  const wasLoaded = runtime.loaded.has(key);
  const page = await runtime.api.history({ limit: 100, sessionId, signal });
  // The page cursor covers every session, but the page holds only this one.
  if (!runtime.synced) {
    runtime.cursor = page.cursor;
    runtime.synced = true;
  }
  runtime.epoch = runtime.epoch ?? page.epoch;
  runtime.loaded.add(key);
  updateChatKey(key, (chat) => chatFromHistoryPage(page, chat, { keepLive: !wasLoaded }));
  return page;
}

export async function refreshAllHistories(runtime: Runtime, signal: AbortSignal): Promise<void> {
  const ids = sessionsOf(runtime.instanceId).map((session) => session.id);
  const active = activeSessionId(runtime.instanceId);
  if (active && !ids.includes(active)) ids.push(active);
  await Promise.all(
    ids.map(async (sessionId) => {
      try {
        await refreshSessionHistory(runtime, sessionId, signal);
      } catch {
        // Keep the previous history of a session that failed to refresh.
      }
    }),
  );
}

export async function loadSessions(runtime: Runtime): Promise<boolean> {
  try {
    const list = await runtime.api.listSessions();
    const current = useSessionsStore.getState().byInstance[runtime.instanceId]?.activeId ?? null;
    useSessionsStore.getState().setSessions(runtime.instanceId, list, current);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      runtime.unpaired = true;
      useSessionsStore.getState().setStatus(runtime.instanceId, "unpaired", error.message);
    } else {
      useSessionsStore.getState().setStatus(
        runtime.instanceId,
        "offline",
        error instanceof Error ? error.message : translateNow("error.network"),
      );
    }
    return false;
  }
}

export async function refreshSessions(instanceId: string): Promise<Session[]> {
  const api = await apiFor(instanceId);
  const list = await api.listSessions();
  const current = useSessionsStore.getState().byInstance[instanceId]?.activeId ?? null;
  useSessionsStore.getState().setSessions(instanceId, list, current);
  return list;
}

export function selectSession(instanceId: string, sessionId: string): void {
  useSessionsStore.getState().setActiveSession(instanceId, sessionId);
  useSessionsStore.getState().clearUnread(keyOf(instanceId, sessionId));
  void ensureSessionLoaded(instanceId, sessionId);
}

/** Switches the main window to an instance and session requested from another window. */
export async function openSessionById(instanceId: string, sessionId: string): Promise<void> {
  const state = useAppStore.getState();
  if (!state.instances.some((item) => item.id === instanceId)) return;
  await state.setActive(instanceId);
  useAppStore.setState({
    activeId: instanceId,
    view: "chat",
    screen: "app",
    settingsSection: null,
    settingsFocus: null,
    sidebarOpen: false,
  });
  if (!runtimes.has(instanceId)) await startSession(instanceId);
  if (!sessionsOf(instanceId).some((session) => session.id === sessionId)) {
    await refreshSessions(instanceId).catch(() => []);
  }
  if (!sessionsOf(instanceId).some((session) => session.id === sessionId)) return;
  selectSession(instanceId, sessionId);
  await ensureSessionLoaded(instanceId, sessionId);
}

export async function createSession(instanceId: string, name: string): Promise<Session> {
  const api = await apiFor(instanceId);
  const created = await api.createSession(name);
  const list = await refreshSessions(instanceId);
  const session = list.find((item) => item.id === created.id) ?? created;
  selectSession(instanceId, session.id);
  return session;
}

export async function renameSession(instanceId: string, id: string, name: string): Promise<Session> {
  const api = await apiFor(instanceId);
  const updated = await api.renameSession(id, name);
  const list = await refreshSessions(instanceId);
  return list.find((item) => item.id === id) ?? updated;
}

export async function deleteSession(
  instanceId: string,
  id: string,
): Promise<{ deleted: string; defaultId: string }> {
  const api = await apiFor(instanceId);
  const wasActive = activeSessionId(instanceId) === id;
  const result = await api.deleteSession(id);
  const key = keyOf(instanceId, id);
  clearLocalOutbox(instanceId, id);
  persistDrafts();
  useChatStore.getState().removeChat(key);
  useSessionsStore.getState().clearUnread(key);
  rejectCallbacksForSession(instanceId, id, new Error(translateNow("error.sessionDeleted")));
  const runtime = runtimes.get(instanceId);
  if (runtime) {
    runtime.loaded.delete(key);
    runtime.loading.delete(key);
  }
  const list = await refreshSessions(instanceId);
  const next = result.defaultId || list.find((item) => item.default)?.id || list[0]?.id || null;
  if (wasActive && next) selectSession(instanceId, next);
  return result;
}

export async function ensureSessionLoaded(instanceId: string, sessionId: string): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime || !sessionId) return;
  const key = keyOf(instanceId, sessionId);
  if (runtime.loaded.has(key)) return;
  const inflight = runtime.loading.get(key);
  if (inflight) return inflight;
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    status: chat.status === "unpaired" ? "unpaired" : "loading",
    error: null,
  }));
  const work = (async () => {
    try {
      await refreshSessionHistory(runtime, sessionId, runtime.controller.signal);
      useSessionsStore.getState().setStatus(instanceId, "ready");
      void flushOutbox(instanceId, sessionId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        runtime.unpaired = true;
        useSessionsStore.getState().setStatus(instanceId, "unpaired", error.message);
        updateChat(instanceId, sessionId, (chat) => ({
          ...chat,
          status: "unpaired",
          error: error.message,
        }));
      } else {
        updateChat(instanceId, sessionId, (chat) => ({
          ...chat,
          status: "offline",
          error: error instanceof Error ? error.message : translateNow("error.network"),
        }));
      }
    } finally {
      runtime.loading.delete(key);
    }
  })();
  runtime.loading.set(key, work);
  return work;
}

export async function retryTurn(
  instanceId: string,
  sessionId: string | undefined,
  userMessageId?: number,
): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) throw new Error(translateNow("error.sessionUnavailable"));
  const sid = targetSessionId(instanceId, sessionId);
  await runtime.api.retry(userMessageId, sid || undefined);
}

export async function reloadHistory(instanceId: string, sessionId?: string): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  const sid = targetSessionId(instanceId, sessionId);
  if (!sid) return;
  updateChat(instanceId, sid, (chat) => ({ ...chat, status: "loading" }));
  try {
    await refreshSessionHistory(runtime, sid, runtime.controller.signal);
    useSessionsStore.getState().setStatus(instanceId, "ready");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      runtime.unpaired = true;
      useSessionsStore.getState().setStatus(instanceId, "unpaired", error.message);
      updateChat(instanceId, sid, (chat) => ({ ...chat, status: "unpaired", error: error.message }));
    } else {
      updateChat(instanceId, sid, (chat) => ({
        ...chat,
        status: "offline",
        error: error instanceof Error ? error.message : translateNow("error.network"),
      }));
    }
  }
}

export async function loadEarlier(instanceId: string, sessionId?: string): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  const sid = targetSessionId(instanceId, sessionId);
  if (!sid) return;
  const chat = chatOf(instanceId, sid);
  if (chat.loadingEarlier || chat.before === null || chat.before === undefined) return;
  updateChat(instanceId, sid, (current) => ({ ...current, loadingEarlier: true }));
  try {
    const page = await runtime.api.history({
      limit: 100,
      before: chat.before,
      epoch: chat.epoch ?? runtime.epoch ?? undefined,
      sessionId: sid,
      signal: runtime.controller.signal,
    });
    updateChat(instanceId, sid, (current) => prependHistoryPage(current, page));
  } catch {
    updateChat(instanceId, sid, (current) => ({ ...current, loadingEarlier: false }));
  }
}
