import { loadUploads } from "./outbox-storage";
import type { KouApi } from "../api/client";
import type { Session } from "../api/models";
import { readLocalJson, writeLocalJson } from "../lib/storage";
import { useAppStore } from "../store/app";
import { chatKey, useChatStore } from "../store/chat";
import type { InstanceChat, OutboxItem, UserMessageItem } from "../store/chat";
import { useSessionsStore } from "../store/sessions";

export interface Runtime {
  instanceId: string;
  api: KouApi;
  token: string;
  controller: AbortController;
  loop: Promise<void>;
  cursor: number;
  epoch: string | null;
  synced: boolean;
  restored: boolean;
  unpaired: boolean;
  flushing: Set<string>;
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** The session list may have changed; the poll loop reloads it until it succeeds. */
  staleList: boolean;
  loaded: Set<string>;
  loading: Map<string, Promise<void>>;
}

export interface DeliveryCallback {
  instanceId: string;
  sessionId: string;
  settle: (error: Error | null) => void;
}

export interface PendingStart {
  promise: Promise<void>;
  controller: AbortController;
}

export const runtimes = new Map<string, Runtime>();
export const starts = new Map<string, PendingStart>();
export const deliveryCallbacks = new Map<string, DeliveryCallback>();
export const OUTBOX_KEY = "kou.outbox.v1";
export const DRAFTS_KEY = "kou.drafts.v1";

export function deliveryKey(instanceId: string, sessionId: string, localId: string): string {
  return JSON.stringify([instanceId, sessionId, localId]);
}

export function settleDelivery(
  instanceId: string,
  sessionId: string,
  localId: string,
  error: Error | null,
): void {
  const key = deliveryKey(instanceId, sessionId, localId);
  const entry = deliveryCallbacks.get(key);
  if (!entry) return;
  deliveryCallbacks.delete(key);
  entry.settle(error);
}

export function rejectCallbacksForInstance(instanceId: string, error: Error): void {
  for (const [key, entry] of Array.from(deliveryCallbacks)) {
    if (entry.instanceId !== instanceId) continue;
    deliveryCallbacks.delete(key);
    entry.settle(error);
  }
}

export function rejectCallbacksForSession(instanceId: string, sessionId: string, error: Error): void {
  for (const [key, entry] of Array.from(deliveryCallbacks)) {
    if (entry.instanceId !== instanceId || entry.sessionId !== sessionId) continue;
    deliveryCallbacks.delete(key);
    entry.settle(error);
  }
}

export function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function sessionsOf(instanceId: string): Session[] {
  return useSessionsStore.getState().byInstance[instanceId]?.list ?? [];
}

export function defaultSessionId(instanceId: string): string | null {
  const list = sessionsOf(instanceId);
  return (list.find((session) => session.default) ?? list[0])?.id ?? null;
}

export function activeSessionId(instanceId: string): string | null {
  return useSessionsStore.getState().byInstance[instanceId]?.activeId ?? null;
}

export function targetSessionId(instanceId: string, sessionId?: string): string {
  return sessionId || activeSessionId(instanceId) || defaultSessionId(instanceId) || "";
}

export function keyOf(instanceId: string, sessionId: string): string {
  return chatKey(instanceId, sessionId);
}

export function chatOf(instanceId: string, sessionId: string): InstanceChat {
  return useChatStore.getState().getChat(keyOf(instanceId, sessionId));
}

export function updateChatKey(key: string, updater: (chat: InstanceChat) => InstanceChat): void {
  useChatStore.getState().updateChat(key, updater);
}

export function updateChat(
  instanceId: string,
  sessionId: string,
  updater: (chat: InstanceChat) => InstanceChat,
): void {
  updateChatKey(keyOf(instanceId, sessionId), updater);
}

export function markActiveUnpaired(instanceId: string, message: string): void {
  const sid = activeSessionId(instanceId);
  if (!sid) return;
  updateChat(instanceId, sid, (chat) => ({ ...chat, status: "unpaired", error: message }));
}

export function markReachable(runtime: Runtime): void {
  const { instanceId } = runtime;
  if (useSessionsStore.getState().byInstance[instanceId]?.status !== "ready") {
    useSessionsStore.getState().setStatus(instanceId, "ready");
  }
  for (const { id } of sessionsOf(instanceId)) {
    if (runtime.loaded.has(keyOf(instanceId, id)) && chatOf(instanceId, id).status === "offline") {
      updateChat(instanceId, id, (chat) => ({ ...chat, status: "ready", error: null }));
    }
  }
}

export function markActiveOffline(instanceId: string, message: string): void {
  const sid = activeSessionId(instanceId);
  if (!sid) return;
  updateChat(instanceId, sid, (chat) => ({
    ...chat,
    status: "offline",
    error: message,
    working: false,
  }));
}

export function optimisticItem(item: OutboxItem): UserMessageItem {
  return {
    kind: "user",
    key: `local-${item.localId}`,
    id: 0,
    localId: item.localId,
    outboxId: item.localId,
    text: item.text,
    at: item.createdAt,
    attachments: [],
    replyTo: item.replyTo ?? null,
    todo: item.todo ?? null,
    pending: item.state !== "failed",
    state: item.state,
    error: item.error ?? null,
    progress: item.progress ?? null,
    uploadId: item.voiceUploadId ?? item.localId,
    localUpload: item.upload
      ? {
          name: item.upload.name,
          mime: item.upload.mime,
          size: item.upload.bytes instanceof Blob ? item.upload.bytes.size : item.upload.bytes.length,
          previewUrl: item.upload.previewUrl,
          voiceDuration: item.upload.voiceDuration,
          peaks: item.upload.peaks,
        }
      : null,
  };
}

export function persistOutbox(): boolean {
  const chats = useChatStore.getState().chats;
  const stored = readLocalJson<Record<string, OutboxItem[]>>(OUTBOX_KEY, {});
  for (const [key, chat] of Object.entries(chats)) {
    const persistable = chat.outbox
      .filter((item) => !item.upload)
      .map((item) => ({ ...item, state: item.state === "sending" ? "queued" : item.state }));
    if (persistable.length > 0) stored[key] = persistable;
    else delete stored[key];
  }
  return writeLocalJson(OUTBOX_KEY, stored);
}

export function persistDrafts(): void {
  const chats = useChatStore.getState().chats;
  const { instances } = useAppStore.getState();
  const stored = Object.fromEntries(
    Object.entries(readLocalJson<Record<string, string>>(DRAFTS_KEY, {})).filter(([key]) =>
      instances.some(({ id }) => key === id || key.startsWith(`${id}:`)),
    ),
  );
  for (const [key, chat] of Object.entries(chats)) {
    if (chat.draftText) stored[key] = chat.draftText;
    else delete stored[key];
  }
  writeLocalJson(DRAFTS_KEY, stored);
}

export async function restoreLocalState(instanceId: string): Promise<void> {
  const outboxStore = readLocalJson<Record<string, OutboxItem[]>>(OUTBOX_KEY, {});
  const drafts = readLocalJson<Record<string, string>>(DRAFTS_KEY, {});
  const sessions = sessionsOf(instanceId);
  const defaultId = defaultSessionId(instanceId);
  let changed = false;
  if (defaultId) {
    const defaultKey = keyOf(instanceId, defaultId);
    const legacyOutbox = outboxStore[instanceId];
    if (legacyOutbox) {
      const existing = outboxStore[defaultKey] ?? [];
      const ids = new Set(existing.map((item) => item.localId));
      outboxStore[defaultKey] = [...existing, ...legacyOutbox.filter((item) => !ids.has(item.localId))];
      delete outboxStore[instanceId];
      changed = true;
    }
    const legacyDraft = drafts[instanceId];
    if (legacyDraft !== undefined) {
      if (!drafts[defaultKey]) drafts[defaultKey] = legacyDraft;
      delete drafts[instanceId];
      changed = true;
    }
  }
  if (changed) {
    writeLocalJson(OUTBOX_KEY, outboxStore);
    writeLocalJson(DRAFTS_KEY, drafts);
  }
  for (const session of sessions) {
    const key = keyOf(instanceId, session.id);
    const restored = [...(outboxStore[key] ?? []), ...await loadUploads(key).catch(() => [])].sort((a, b) => a.createdAt - b.createdAt);
    const draft = drafts[key] ?? "";
    if (restored.length === 0 && !draft) continue;
    updateChatKey(key, (chat) => {
      const existingKeys = new Set(chat.items.map((item) => item.key));
      const items = [...chat.items];
      for (const item of restored) {
        const itemKey = `local-${item.localId}`;
        if (!existingKeys.has(itemKey)) items.push(optimisticItem(item));
      }
      const outboxIds = new Set(chat.outbox.map((item) => item.localId));
      const outbox = [...chat.outbox, ...restored.filter((item) => !outboxIds.has(item.localId))]
        .sort((a, b) => a.createdAt - b.createdAt);
      return { ...chat, items, outbox, draftText: chat.draftText || draft };
    });
  }
}

