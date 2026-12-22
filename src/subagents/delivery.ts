// Persist summary BEFORE scheduling the reading turn: a new message may abort it.
import { setTimeout as delay } from "node:timers/promises";
import type { Incoming } from "../gateway/channel.js";
import type { PendingSubagentResult, TranscriptMessage } from "../session/store.js";
import { log } from "../logger.js";
import { formatSubagentResult } from "./pool.js";
import type { SubagentOutcome } from "./pool.js";

export const SUBAGENT_MESSAGE_NAME = "delegate_task";


export function subagentResultTag(outcome: Pick<SubagentOutcome, "id">, at: string): string {
  return `${outcome.id}@${at}`;
}


function tagMarker(tag: string): string {
  return `[subagent-result:${tag}]`;
}

export function subagentResultMessage(outcome: SubagentOutcome, at: string): TranscriptMessage {
  return {
    role: "assistant",
    name: SUBAGENT_MESSAGE_NAME,
    content: formatSubagentResult(outcome, subagentResultTag(outcome, at)),
    at,
  };
}


export function subagentResultTrigger(outcome: Pick<SubagentOutcome, "id" | "ok">, at: string): string {
  const marker = tagMarker(subagentResultTag(outcome, at));
  if (!outcome.ok) {
    return `[subagent notice] A background subagent did not produce a result; the message tagged ${marker} says why.`;
  }
  return (
    `[subagent notice] A background subagent finished. Its result is the message tagged ${marker}, which is not ` +
    "necessarily the previous message; read it and decide whether there is anything worth telling the user."
  );
}

interface NoticeDeliveryDeps {
  schedule: (msg: Incoming) => Promise<unknown>;
  target: (sessionId: string) => { channel: string; user: string };
  release: (notice: PendingSubagentResult, sessionId: string) => Promise<void>;
  retry: { signal: AbortSignal; delayMs?: number };
}

interface SubagentDeliveryDeps extends NoticeDeliveryDeps {
  persist: (message: TranscriptMessage, notice: PendingSubagentResult, sessionId: string) => Promise<void>;
  now?: () => Date;
}

export interface PendingSubagentNotice {
  sessionId: string;
  notice: PendingSubagentResult;
}

export function createSubagentDelivery(
  deps: SubagentDeliveryDeps,
): (outcome: SubagentOutcome, at: string | undefined, sessionId: string) => Promise<void> {
  const now = deps.now ?? (() => new Date());
  return async (outcome, at, sessionId) => {
    const stamp = at ?? now().toISOString();
    const notice = { id: outcome.id, at: stamp, ok: outcome.ok };
    await deps.persist(subagentResultMessage(outcome, stamp), notice, sessionId);
    await deliverNotice(notice, sessionId, deps);
  };
}

async function deliverNotice(
  notice: PendingSubagentResult,
  sessionId: string,
  deps: NoticeDeliveryDeps,
): Promise<void> {
  const { signal, delayMs = 60_000 } = deps.retry;
  const text = subagentResultTrigger(notice, notice.at);
  while (!signal.aborted) {
    try {
      await deps.schedule({
        ...deps.target(sessionId),
        sessionId,
        id: notice.id,
        text,
        name: SUBAGENT_MESSAGE_NAME,
      });
    } catch (err) {
      log.error(`[subagent] notice ${notice.id} left pending: ${err instanceof Error ? err.message : String(err)}`);
      await delay(delayMs, undefined, { signal, ref: false }).catch((err: unknown) => {
        if (!signal.aborted) throw err;
      });
      continue;
    }
    await deps.release(notice, sessionId);
    return;
  }
}

/** Re-queues notices a shutdown left unread. */
export async function resumeSubagentNotices(
  notices: PendingSubagentNotice[],
  deps: NoticeDeliveryDeps,
): Promise<void> {
  await Promise.all(notices.map(({ notice, sessionId }) => deliverNotice(notice, sessionId, deps)));
}
