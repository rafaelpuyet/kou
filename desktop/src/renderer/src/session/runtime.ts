import { ApiError, KouApi, TimeoutError } from "../api/client";
import { translateNow } from "../i18n";
import { getBridge } from "../lib/bridge";
import { useAppStore } from "../store/app";
import { useChatStore } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { ensureSessionLoaded, loadSessions, refreshAllHistories } from "./history";
import { routeEvents } from "./notify";
import { flushAll } from "./outbox";
import { activeSessionId, chatOf, keyOf, markActiveOffline, markActiveUnpaired, rejectCallbacksForInstance, restoreLocalState, runtimes, sessionsOf, sleep, starts, updateChat } from "./state";
import type { PendingStart, Runtime } from "./state";

export async function pendingLoop(runtime: Runtime): Promise<void> {
  const { instanceId, api, controller } = runtime;
  const signal = controller.signal;
  let backoff = 1000;
  while (!signal.aborted) {
    if (runtime.unpaired) break;
    if (sessionsOf(instanceId).length === 0) {
      const loaded = await loadSessions(runtime);
      if (signal.aborted) break;
      if (!loaded) {
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 10_000);
        continue;
      }
      await restoreLocalState(instanceId);
      const active = activeSessionId(instanceId);
      if (active) await ensureSessionLoaded(instanceId, active);
      if (signal.aborted) break;
    }
    try {
      const pending = await api.pending(runtime.cursor, {
        wait: 25,
        epoch: runtime.epoch ?? undefined,
        signal,
      });
      if (signal.aborted) break;
      if (pending.reset || (runtime.epoch && pending.epoch && pending.epoch !== runtime.epoch)) {
        runtime.epoch = pending.epoch ?? runtime.epoch;
        runtime.cursor = Math.max(runtime.cursor, pending.cursor);
        await refreshAllHistories(runtime, signal);
        if (signal.aborted) break;
        useSessionsStore.getState().setStatus(instanceId, "ready");
        const activeAfterReset = activeSessionId(instanceId);
        if (activeAfterReset && chatOf(instanceId, activeAfterReset).status === "offline") {
          updateChat(instanceId, activeAfterReset, (chat) => ({ ...chat, status: "ready", error: null }));
        }
        flushAll(instanceId);
      } else {
        runtime.cursor = Math.max(runtime.cursor, pending.cursor);
        runtime.epoch = pending.epoch ?? runtime.epoch;
        if (pending.events.length > 0) {
          routeEvents(runtime, pending.events);
          flushAll(instanceId);
        }
        const state = useSessionsStore.getState().byInstance[instanceId];
        if (state && state.status !== "ready") {
          useSessionsStore.getState().setStatus(instanceId, "ready");
        }
        const active = activeSessionId(instanceId);
        if (active) {
          if (chatOf(instanceId, active).status === "offline") {
            updateChat(instanceId, active, (chat) => ({ ...chat, status: "ready", error: null }));
          }
          if (!runtime.loaded.has(keyOf(instanceId, active))) {
            void ensureSessionLoaded(instanceId, active);
          }
        }
        // A successful poll means the server is reachable again: drain anything that was
        // queued while offline, even when no new event arrived to trigger it.
        flushAll(instanceId);
      }
      backoff = 1000;
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof ApiError && error.status === 401) {
        runtime.unpaired = true;
        useSessionsStore.getState().setStatus(instanceId, "unpaired", error.message);
        markActiveUnpaired(instanceId, error.message);
        break;
      }
      const message =
        error instanceof TimeoutError
          ? error.message
          : error instanceof Error
            ? error.message
            : translateNow("error.network");
      useSessionsStore.getState().setStatus(instanceId, "offline", message);
      markActiveOffline(instanceId, message);
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
}

export async function ensureApi(instanceId: string): Promise<KouApi> {
  const existing = runtimes.get(instanceId);
  if (existing) return existing.api;
  const kou = getBridge();
  if (!kou) throw new Error(translateNow("error.bridgeUnavailable"));
  const record = useAppStore.getState().instances.find((item) => item.id === instanceId);
  if (!record) throw new Error(translateNow("error.instanceNotFound"));
  const token = (await kou.instances.token(instanceId)) ?? "";
  return new KouApi({ baseUrl: record.baseUrl, token, scope: instanceId });
}

export function startSession(instanceId: string): Promise<void> {
  if (runtimes.has(instanceId)) return Promise.resolve();
  const existing = starts.get(instanceId);
  if (existing) return existing.promise;
  const controller = new AbortController();
  const entry: PendingStart = { promise: Promise.resolve(), controller };
  const promise = startSessionRuntime(instanceId, controller).finally(() => {
    if (starts.get(instanceId) === entry) starts.delete(instanceId);
  });
  entry.promise = promise;
  starts.set(instanceId, entry);
  return promise;
}

export async function startSessionRuntime(instanceId: string, controller: AbortController): Promise<void> {
  const kou = getBridge();
  if (!kou) return;
  const record = useAppStore.getState().instances.find((item) => item.id === instanceId);
  if (!record) return;
  const token = (await kou.instances.token(instanceId)) ?? "";
  if (controller.signal.aborted) return;
  const api = new KouApi({
    baseUrl: record.baseUrl,
    token,
    scope: instanceId,
    onUnauthorized: () => {
      const current = runtimes.get(instanceId);
      if (current) current.unpaired = true;
      useSessionsStore.getState().setStatus(instanceId, "unpaired", "unpaired");
      markActiveUnpaired(instanceId, "unpaired");
    },
  });
  const runtime: Runtime = {
    instanceId,
    api,
    token,
    controller,
    loop: Promise.resolve(),
    cursor: 0,
    epoch: null,
    unpaired: false,
    flushing: new Set(),
    retryTimers: new Map(),
    loaded: new Set(),
    loading: new Map(),
  };
  if (runtimes.has(instanceId)) return;
  runtimes.set(instanceId, runtime);
  useSessionsStore.getState().setLoading(instanceId);

  // Register the device signing key when possible; harmless if the server already knows it.
  void kou.deviceKey
    .publicKey()
    .then((publicKey) => api.registerDeviceKey(publicKey))
    .catch(() => undefined);

  const loaded = await loadSessions(runtime);
  if (controller.signal.aborted) return;
  if (loaded) {
    await restoreLocalState(instanceId);
    const active = activeSessionId(instanceId);
    if (active) await ensureSessionLoaded(instanceId, active);
    if (controller.signal.aborted) return;
    flushAll(instanceId);
  }
  runtime.loop = pendingLoop(runtime);
}

export function stopSession(instanceId: string): void {
  const start = starts.get(instanceId);
  if (start) {
    start.controller.abort();
    starts.delete(instanceId);
  }
  const runtime = runtimes.get(instanceId);
  if (runtime) {
    runtime.controller.abort();
    for (const timer of runtime.retryTimers.values()) clearTimeout(timer);
    runtime.retryTimers.clear();
    runtimes.delete(instanceId);
    useSessionsStore.getState().removeInstance(instanceId);
    const chats = useChatStore.getState().chats;
    for (const key of Object.keys(chats)) {
      if (key === instanceId || key.startsWith(`${instanceId}:`)) {
        useChatStore.getState().removeChat(key);
      }
    }
  }
  rejectCallbacksForInstance(instanceId, new Error(translateNow("error.sessionStopped")));
}

export function startAllSessions(): void {
  for (const instance of useAppStore.getState().instances) {
    void startSession(instance.id);
  }
}
