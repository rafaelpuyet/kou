import {
  FREE_TEXT_OPTION,
  NO_ANSWER_NOTE,
  questionOptions,
} from "../tools/ask-user.js";
import type { AskDeadline, AskOutcome } from "../tools/ask-user.js";
import type { GatewayState, PendingAsk } from "./gateway-state.js";

export type AskState = Pick<GatewayState, "pendingAsks" | "askToken">;

/**
 * Registers one conversation's pending question. `signal` drops the slot when the turn is cut.
 */
export function awaitAnswer(
  state: AskState,
  key: string,
  options: string[],
  deadline: AskDeadline,
  signal?: AbortSignal,
): Promise<AskOutcome> {
  cancelPendingAsk(state, key, new Error("[gateway] question superseded"));
  const pendingAsks = state.pendingAsks;
  state.askToken += 1;
  const token = `q${state.askToken}`;
  return new Promise<AskOutcome>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      pendingAsks.delete(key);
      fn();
    };
    const onAbort = (): void => settle(() => reject(new Error("[gateway] question cancelled")));
    const remaining = deadline.remaining();
    if (remaining <= 0) {
      settle(() => resolve({ status: "no-answer", note: NO_ANSWER_NOTE }));
      return;
    }
    if (Number.isFinite(remaining)) {
      timer = setTimeout(() => settle(() => resolve({ status: "no-answer", note: NO_ANSWER_NOTE })), remaining);
      timer.unref?.();
    }
    if (signal?.aborted === true) {
      settle(() => reject(new Error("[gateway] question cancelled")));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingAsks.set(key, {
      options,
      freeText: false,
      token,
      resolve: (outcome) => settle(() => resolve(outcome)),
      reject: (err) => settle(() => reject(err)),
    });
  });
}

export function resolvePendingAsk(state: Pick<GatewayState, "pendingAsks">, key: string, outcome: AskOutcome): void {
  state.pendingAsks.get(key)?.resolve(outcome);
}

export function cancelPendingAsk(state: Pick<GatewayState, "pendingAsks">, key: string, err: Error): void {
  state.pendingAsks.get(key)?.reject(err);
}

/** A choice button was pressed (`kou:answer:<token>:<index>`); a stale token is ignored. */
export function handleAnswerCallback(
  state: Pick<GatewayState, "pendingAsks">,
  channel: string,
  user: string,
  data: string,
): boolean {
  const m = /^kou:answer:([^:]+):(\d+)$/.exec(data);
  if (m === null) return false;
  const legacy = `${channel}:${user}`;
  const prefix = `${legacy}:`;
  let key: string | undefined;
  let pending: PendingAsk | undefined;
  for (const [candidate, entry] of state.pendingAsks) {
    if ((candidate === legacy || candidate.startsWith(prefix)) && entry.token === m[1]) {
      key = candidate;
      pending = entry;
      break;
    }
  }
  if (key === undefined || pending === undefined) return false;
  const all = questionOptions(pending.options);
  const option = all[Number(m[2])];
  if (option === undefined) return false;
  if (option === FREE_TEXT_OPTION) {
    pending.freeText = true;
    return true;
  }
  resolvePendingAsk(state, key, { status: "answered", answer: option });
  return true;
}
