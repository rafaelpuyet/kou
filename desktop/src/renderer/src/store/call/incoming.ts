import { chatKey, useChatStore } from "../chat";
import { useCallStore } from "./store";
import { beginCall } from "./transport";

function incomingKey(instanceId: string, sessionId?: string): string {
  return sessionId ? chatKey(instanceId, sessionId) : instanceId;
}

function clearIncoming(instanceId: string, sessionId?: string): void {
  const key = incomingKey(instanceId, sessionId);
  const chat = useChatStore.getState().chats[key];
  if (!chat?.incomingCall) return;
  useChatStore.getState().updateChat(key, (current) => ({ ...current, incomingCall: null }));
}

export function acceptIncomingCall(instanceId: string, sessionId?: string): void {
  const state = useCallStore.getState();
  if (state.status === "connecting" || state.status === "live") return;
  const key = incomingKey(instanceId, sessionId);
  const invitation = useChatStore.getState().chats[key]?.incomingCall ?? null;
  if (!invitation) return;
  clearIncoming(instanceId, sessionId);
  if (invitation.expiresAt <= Date.now()) return;
  void beginCall(instanceId, sessionId, "incoming", invitation.id);
}

export function declineIncomingCall(instanceId: string, sessionId?: string): void {
  clearIncoming(instanceId, sessionId);
}
