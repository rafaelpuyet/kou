import { removeUpload, saveUpload } from "./outbox-storage";
import { clearVoiceDrafts } from "./voice-drafts";
import { ApiError, UploadCancelled } from "../api/client";
import { translateNow } from "../i18n";
import type { TodoSummary } from "../api/models";
import { isUploadId, newUploadId } from "../components/chat/helpers";
import { emptyChat } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import type { OutboxItem, OutboxUpload, UserMessageItem } from "../store/chat";
import { activeSessionId, chatOf, deliveryCallbacks, deliveryKey, keyOf, optimisticItem, persistDrafts, persistOutbox, rejectCallbacksForSession, runtimes, sessionsOf, settleDelivery, targetSessionId, updateChat } from "./state";

const staging = new Set<string>();

function stageMessage(instanceId: string, sessionId: string, item: OutboxItem): void {
  const failed = () => {
    staging.delete(item.localId);
    const error = translateNow("error.saveOutbox");
    patchOutboxItem(instanceId, sessionId, item.localId,
      { state: "failed", error }, { state: "failed", pending: false, error });
    settleDelivery(instanceId, sessionId, item.localId, new Error(error));
  };
  if (!item.upload) {
    if (!persistOutbox()) {
      failed();
      return;
    }
    void flushOutbox(instanceId, sessionId);
    return;
  }
  staging.add(item.localId);
  void saveUpload(keyOf(instanceId, sessionId), item).then(() => {
    staging.delete(item.localId);
    void flushOutbox(instanceId, sessionId);
  }, failed);
}

export function flushAll(instanceId: string): void {
  for (const session of sessionsOf(instanceId)) {
    void flushOutbox(instanceId, session.id);
  }
}
export function setDraftText(instanceId: string, sessionId: string, text: string): void {
  updateChat(instanceId, sessionId, (chat) => ({ ...chat, draftText: text }));
  persistDrafts();
}

export function sendMessage(
  instanceId: string,
  sessionId: string,
  text: string,
  upload?: OutboxUpload,
  options: {
    voiceUploadId?: string;
    replyTo?: number | null;
    todo?: TodoSummary | null;
    onResult?: (error: Error | null) => void;
  } = {},
): string {
  const localId = newUploadId();
  const voiceUploadId =
    options.voiceUploadId === undefined
      ? upload?.isAudio ? localId : undefined
      : isUploadId(options.voiceUploadId)
        ? options.voiceUploadId
        : newUploadId();
  const item: OutboxItem = {
    localId,
    text,
    // IndexedDB can restore Blob handles without loading every file into the JS heap.
    upload: upload ? { ...upload, bytes: new Blob([upload.bytes as BlobPart], { type: upload.mime }) } : undefined,
    voiceUploadId,
    replyTo: options.replyTo ?? null,
    todo: options.todo ?? null,
    createdAt: Date.now(),
    state: "queued",
    error: null,
    progress: null,
  };
  if (options.onResult) {
    deliveryCallbacks.set(deliveryKey(instanceId, sessionId, localId), {
      instanceId,
      sessionId,
      settle: options.onResult,
    });
  }
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    outbox: [...chat.outbox, item],
    items: [...chat.items, optimisticItem(item)],
  }));
  stageMessage(instanceId, sessionId, item);
  return localId;
}

/** Sends a message from a view action through the same outbox path as the composer. */
export function sendPrompt(instanceId: string, sessionId: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const runtime = runtimes.get(instanceId);
    if (!runtime) {
      reject(new Error(translateNow("error.sessionUnavailable")));
      return;
    }
    if (chatOf(instanceId, sessionId).status !== "ready") {
      reject(new Error("Offline"));
      return;
    }
    sendMessage(instanceId, sessionId, text, undefined, {
      onResult: (error) => (error ? reject(error) : resolve()),
    });
  });
}

export function patchOutboxItem(
  instanceId: string,
  sessionId: string,
  localId: string,
  patch: Partial<OutboxItem>,
  itemPatch?: Partial<UserMessageItem>,
): void {
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    outbox: chat.outbox.map((item) =>
      item.localId === localId ? { ...item, ...patch } : item,
    ),
    items: chat.items.map((item) => {
      if (item.kind === "user" && item.localId === localId) {
        const updated: UserMessageItem = { ...item, ...itemPatch };
        if (patch.state) updated.state = patch.state;
        if (patch.error !== undefined) updated.error = patch.error;
        if (patch.progress !== undefined) updated.progress = patch.progress;
        return updated;
      }
      return item;
    }),
  }));
}

export function scheduleRetry(instanceId: string, sessionId: string): void {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  const key = keyOf(instanceId, sessionId);
  if (runtime.retryTimers.has(key)) return;
  runtime.retryTimers.set(
    key,
    setTimeout(() => {
      runtime.retryTimers.delete(key);
      void flushOutbox(instanceId, sessionId);
    }, 4000),
  );
}

export async function flushOutbox(instanceId: string, sessionId?: string): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  const sid = sessionId ?? activeSessionId(instanceId);
  if (!sid) return;
  const key = keyOf(instanceId, sid);
  if (runtime.flushing.has(key)) return;
  if (!runtime.restored || useSessionsStore.getState().byInstance[instanceId]?.status !== "ready") return;
  runtime.flushing.add(key);
  try {
    while (!runtime.controller.signal.aborted) {
      const latest = chatOf(instanceId, sid).outbox.find((entry) => entry.state === "queued");
      if (!latest || staging.has(latest.localId)) break;
      const item = latest;
      const id = item.localId.replaceAll("-", "");
      const deliveryId = isUploadId(id) ? id : undefined;
      patchOutboxItem(instanceId, sid, item.localId, { state: "sending", error: null, progress: 0 }, {
        pending: true,
        state: "sending",
        error: null,
        progress: 0,
      });
      try {
        if (latest.upload) {
          let voiceUploadId = latest.voiceUploadId;
          if (latest.upload.isAudio && !isUploadId(voiceUploadId)) {
            voiceUploadId = newUploadId();
            patchOutboxItem(instanceId, sid, item.localId, { voiceUploadId }, { uploadId: voiceUploadId });
          }
          await runtime.api.upload({
            name: latest.upload.name,
            bytes: latest.upload.bytes instanceof Blob ? new Uint8Array(await latest.upload.bytes.arrayBuffer()) : latest.upload.bytes,
            mime: latest.upload.mime,
            caption: latest.text,
            voiceUploadId,
            deliveryId: voiceUploadId ? undefined : deliveryId,
            replyTo: latest.replyTo,
            todo: latest.todo,
            sessionId: sid,
            onProgress: (progress) => {
              patchOutboxItem(instanceId, sid, item.localId, { progress }, { progress });
            },
            signal: runtime.controller.signal,
          });
        } else {
          await runtime.api.send(latest.text, latest.replyTo, latest.todo, sid, deliveryId);
        }
        if (latest.upload) await removeUpload(key, item.localId);
        updateChat(instanceId, sid, (current) => ({
          ...current,
          outbox: current.outbox.filter((entry) => entry.localId !== item.localId),
          items: current.items.map((entry) =>
            entry.kind === "user" && entry.localId === item.localId
              ? { ...entry, pending: false, state: undefined, error: null, progress: 1 }
              : entry,
          ),
        }));
        persistOutbox();
        settleDelivery(instanceId, sid, item.localId, null);
      } catch (error) {
        if (error instanceof UploadCancelled || runtime.controller.signal.aborted) {
          patchOutboxItem(instanceId, sid, item.localId, { state: "queued", progress: null }, { pending: true });
          break;
        }
        const message = error instanceof Error ? error.message : translateNow("error.network");
        const retryable =
          !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
        if (retryable) {
          patchOutboxItem(
            instanceId,
            sid,
            item.localId,
            { state: "queued", error: message, progress: null },
            { pending: true, state: "queued", error: message, progress: null },
          );
          persistOutbox();
          scheduleRetry(instanceId, sid);
          break;
        }
        if (!latest.upload && deliveryCallbacks.has(deliveryKey(instanceId, sid, item.localId))) {
          updateChat(instanceId, sid, (current) => ({
            ...current,
            outbox: current.outbox.filter((entry) => entry.localId !== item.localId),
            items: current.items.filter((entry) => !(entry.kind === "user" && entry.localId === item.localId)),
          }));
          persistOutbox();
          settleDelivery(
            instanceId,
            sid,
            item.localId,
            error instanceof Error ? error : new Error(message),
          );
          continue;
        }
        patchOutboxItem(
          instanceId,
          sid,
          item.localId,
          { state: "failed", error: message, progress: null },
          { pending: false, state: "failed", error: message, progress: null },
        );
        persistOutbox();
        if (latest.upload) {
          await saveUpload(key, { ...latest, state: "failed", error: message }).catch(() => undefined);
          settleDelivery(instanceId, sid, item.localId, new Error(message));
        }
        break;
      }
    }
  } finally {
    runtime.flushing.delete(key);
  }
}

export function retryOutbox(instanceId: string, sessionId: string, localId: string): void {
  patchOutboxItem(instanceId, sessionId, localId, { state: "queued", error: null, progress: 0 }, {
    pending: true,
    state: "queued",
    error: null,
    progress: 0,
  });
  const item = chatOf(instanceId, sessionId).outbox.find((entry) => entry.localId === localId);
  if (item) stageMessage(instanceId, sessionId, item);
}

export function discardOutbox(instanceId: string, sessionId: string, localId: string): void {
  if (chatOf(instanceId, sessionId).outbox.some((entry) => entry.localId === localId && entry.upload)) {
    void removeUpload(keyOf(instanceId, sessionId), localId);
  }
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    outbox: chat.outbox.filter((item) => item.localId !== localId),
    items: chat.items.filter((item) => !(item.kind === "user" && item.localId === localId)),
  }));
  persistOutbox();
  settleDelivery(instanceId, sessionId, localId, new Error(translateNow("error.messageDiscarded")));
}
export function clearLocalOutbox(instanceId: string, sessionId?: string): void {
  const sid = targetSessionId(instanceId, sessionId);
  if (!sid) return;
  for (const item of chatOf(instanceId, sid).outbox) if (item.upload) void removeUpload(keyOf(instanceId, sid), item.localId);
  void clearVoiceDrafts(`${keyOf(instanceId, sid)}\n`).catch(() => undefined);
  updateChat(instanceId, sid, () => emptyChat());
  persistOutbox();
  rejectCallbacksForSession(instanceId, sid, new Error(translateNow("error.outboxCleared")));
}

