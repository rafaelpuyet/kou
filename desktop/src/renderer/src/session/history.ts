import { ApiError, type KouApi } from "../api/client";
import { translateNow } from "../i18n";
import type { HistoryPage, Session } from "../api/models";
import { useAppStore } from "../store/app";
import { chatFromHistoryPage, prependHistoryPage, useChatStore } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { apiFor } from "./actions";
import { clearLocalOutbox, flushOutbox } from "./outbox";
import { dropUnread } from "./read";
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
        // Keep the previous history of a session that failed to refresh, and load it again when it is opened.
        runtime.loaded.delete(keyOf(runtime.instanceId, sessionId));
      }
    }),
  );
}

const listRequests = new Map<string, number>();

/** Loads the list, keeps the open session if it still exists and forgets what was deleted elsewhere. */
async function fetchSessions(instanceId: string, api: KouApi): Promise<Session[]> {
  const request = (listRequests.get(instanceId) ?? 0) + 1;
  listRequests.set(instanceId, request);
  const list = await api.listSessions();
  // A slower, older answer must not undo a newer one.
  if (listRequests.get(instanceId) !== request) return list;
  const before = sessionsOf(instanceId).map((session) => keyOf(instanceId, session.id));
  useSessionsStore.getState().setSessions(instanceId, list, activeSessionId(instanceId));
  if (list.length === 0) return list;
  const alive = new Set(list.map((session) => keyOf(instanceId, session.id)));
  const prefix = keyOf(instanceId, "");
  const local = new Set([...before, ...Object.keys(useChatStore.getState().chats), ...Object.keys(useSessionsStore.getState().unread)]);
  for (const key of local) {
    if (key.startsWith(prefix) && key !== prefix && !alive.has(key)) forgetSession(instanceId, key.slice(prefix.length));
  }
  return list;
}

/** Drops everything this device keeps about a deleted session, drafts included. */
function forgetSession(instanceId: string, id: string): void {
  const key = keyOf(instanceId, id);
  clearLocalOutbox(instanceId, id);
  // Saved while the emptied chat is still there: that is what erases its stored draft.
  persistDrafts();
  useChatStore.getState().removeChat(key);
  dropUnread(instanceId, id);
  rejectCallbacksForSession(instanceId, id, new Error(translateNow("error.sessionDeleted")));
  const runtime = runtimes.get(instanceId);
  runtime?.loaded.delete(key);
  runtime?.loading.delete(key);
}

export async function loadSessions(runtime: Runtime): Promise<boolean> {
  try {
    await fetchSessions(runtime.instanceId, runtime.api);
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
  return fetchSessions(instanceId, await apiFor(instanceId));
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
  // The server also announces the new session, and that newer request can still be on its way.
  if (!sessionsOf(instanceId).some((item) => item.id === session.id)) {
    useSessionsStore.getState().setSessions(instanceId, list, session.id);
  }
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
  forgetSession(instanceId, id);
  const list = await refreshSessions(instanceId);
  const next = result.defaultId || list.find((item) => item.default)?.id || list[0]?.id || null;
  if (wasActive && next) selectSession(instanceId, next);
  return result;
}

export async function ensureSessionLoaded(instanceId: string, sessionId: string): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime || !sessionId) return;
  const key = keyOf(instanceId, sessionId);
  if (runtime.loaded.has(key)) {
    const status = useSessionsStore.getState().byInstance[instanceId]?.status;
    if (status === "offline" || status === "unpaired") updateChat(instanceId, sessionId, (chat) => ({ ...chat, status }));
    return;
  }
  const inflight = runtime.loading.get(key);
  if (inflight) return inflight;
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    status: chat.status === "unpaired" || chat.status === "offline" ? chat.status : "loading",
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
