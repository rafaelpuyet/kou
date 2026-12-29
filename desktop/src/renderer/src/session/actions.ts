import { ApiError, KouApi } from "../api/client";
import { translateNow } from "../i18n";
import type { HandoffCloseStatus } from "../api/models";
import { getBridge } from "../lib/bridge";
import { useAppStore } from "../store/app";
import type { InstanceChat } from "../store/chat";
import { chatOf, runtimes, updateChat } from "./state";

export async function answerApproval(
  instanceId: string,
  sessionId: string,
  requestId: string,
  side: string,
  pin?: string,
  credentialId?: string,
  automatic?: boolean,
): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  const approval = chatOf(instanceId, sessionId).approvals.find((item) => item.requestId === requestId);
  if (!approval) return;
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    approvals: chat.approvals.map((item) =>
      item.requestId === requestId
        ? {
            ...item,
            resolving: true,
            error: null,
            errorCode: null,
            retryAfterSeconds: null,
            lockoutUntil: null,
          }
        : item,
    ),
  }));
  try {
    if (pin !== undefined) await runtime.api.unlockVault(pin);
    let signature: string | undefined;
    if (approval.event.requiresSignature && approval.event.challenge) {
      const kou = getBridge();
      if (!kou) throw new Error(translateNow("error.bridgeUnavailable"));
      signature = await kou.deviceKey.sign(approval.event.challenge);
    }
    await runtime.api.answer(requestId, side, signature, credentialId, automatic);
    updateChat(instanceId, sessionId, (chat) => ({
      ...chat,
      approvals: chat.approvals.map((item) =>
        item.requestId === requestId
          ? {
              ...item,
              resolving: false,
              resolvedSide: side,
              error: null,
              errorCode: null,
              retryAfterSeconds: null,
              lockoutUntil: null,
            }
          : item,
      ),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : translateNow("error.requestFailed");
    const errorCode = error instanceof ApiError ? error.code || null : null;
    // Whoever keeps missing the PIN is not the person: the request goes with it.
    if (pin !== undefined && errorCode === "locked_out") {
      await answerApproval(instanceId, sessionId, requestId, "no");
      return;
    }
    const closed = errorCode === "approval_not_found" || errorCode === "approval_expired";
    const retryAfterSeconds = error instanceof ApiError ? (error.retryAfterSeconds ?? null) : null;
    const lockoutUntil =
      error instanceof ApiError
        ? (error.lockoutUntil ?? (retryAfterSeconds ? Date.now() + retryAfterSeconds * 1000 : null))
        : null;
    updateChat(instanceId, sessionId, (chat) => ({
      ...chat,
      approvals: chat.approvals.map((item) =>
        item.requestId === requestId
          ? {
              ...item,
              resolving: false,
              expired: closed || item.expired,
              error: message,
              errorCode,
              retryAfterSeconds,
              lockoutUntil,
            }
          : item,
      ),
    }));
  }
}

export function patchQuestion(
  instanceId: string,
  sessionId: string,
  id: number,
  patch: (question: NonNullable<Extract<InstanceChat["items"][number], { kind: "question" }>["question"]>) => NonNullable<Extract<InstanceChat["items"][number], { kind: "question" }>["question"]>,
): void {
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    items: chat.items.map((item) =>
      item.kind === "question" && item.id === id
        ? { ...item, question: patch(item.question) }
        : item,
    ),
  }));
}

export async function answerQuestion(
  instanceId: string,
  sessionId: string,
  id: number,
  answer: string | string[] | null,
): Promise<void> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) return;
  await runtime.api.answerQuestion(id, answer);
  patchQuestion(instanceId, sessionId, id, (question) => ({
    ...question,
    result: answer === null ? { state: "interrupted", answer: null } : { state: "answered", answer: Array.isArray(answer) ? answer.map((a, i) => (i + 1) + ". " + a).join("\n") : answer },
  }));
}

export async function answerQuestionAudio(
  instanceId: string,
  sessionId: string,
  id: number,
  audio: Uint8Array,
): Promise<string> {
  const runtime = runtimes.get(instanceId);
  if (!runtime) throw new Error(translateNow("error.sessionUnavailable"));
  const answer = await runtime.api.answerQuestionAudio(id, audio);
  patchQuestion(instanceId, sessionId, id, (question) => ({
    ...question,
    result: { state: "answered", answer },
  }));
  return answer;
}

export function markHandoffDone(
  instanceId: string,
  sessionId: string,
  handoffId: string,
  status: HandoffCloseStatus,
): void {
  updateChat(instanceId, sessionId, (chat) => ({
    ...chat,
    items: chat.items.map((item) =>
      item.kind === "handoff" && item.handoff.id === handoffId
        ? { ...item, handoff: { ...item.handoff, closed: true, status } }
        : item,
    ),
  }));
}

export async function apiFor(instanceId: string): Promise<KouApi> {
  const runtime = runtimes.get(instanceId);
  if (runtime) return runtime.api;
  const kou = getBridge();
  const record = useAppStore.getState().instances.find((item) => item.id === instanceId);
  if (!record) throw new Error(translateNow("error.instanceNotFound"));
  const token = kou ? ((await kou.instances.token(instanceId)) ?? "") : "";
  return new KouApi({ baseUrl: record.baseUrl, token, scope: instanceId });
}

export function isSessionRunning(instanceId: string): boolean {
  return runtimes.has(instanceId);
}

