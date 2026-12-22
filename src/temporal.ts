// Temporal awareness shared by the main turn and scheduled runs: the bracket that
// opens a message and carries how long since the user last heard from us.
import { lastNoticeAt, loadTranscript } from "./session/store.js";
import { isSilentText } from "./tools/send-message.js";
import { formatGap, formatStamp } from "./llm/messages.js";

/** Time of the last message actually sent to the user (assistant, not a silence marker). */
export function lastSentAt(all: ReadonlyArray<{ role: string; content: string; at?: string }>): string | undefined {
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i];
    if (m !== undefined && m.role === "assistant" && !isSilentText(m.content)) return m.at;
  }
  return undefined;
}

/** Later of two ISO timestamps (ISO-8601 sorts lexically). undefined only when
 * neither is set. */
export function laterOf(a: string | undefined, b: string | undefined): string | undefined {
  const left = (a ?? "").trim();
  const right = (b ?? "").trim();
  if (left === "") return right === "" ? undefined : right;
  if (right === "") return left;
  return left >= right ? left : right;
}

/** Last real contact with the user: a delivered reply OR a delivered product
 * notice (a scheduled notification, an undelivered-message warning). Notices
 * are the product's own messages, so they move the gap like any other send. */
export async function lastContactAt(dataDir: string, agentId: string): Promise<string | undefined> {
  const sent = lastSentAt(await loadTranscript(dataDir, agentId));
  const notice = await lastNoticeAt(dataDir, agentId).catch(() => undefined);
  return laterOf(sent, notice);
}

/** Opening bracket for a message that starts a conversation (main cold start or a scheduled run). */
export function openingWhen(prevSentAt: string | undefined, now: Date = new Date()): string {
  const parts = [formatStamp(now.toISOString())];
  if (prevSentAt !== undefined && prevSentAt.trim() !== "") {
    parts.push(`${formatGap(now.getTime() - new Date(prevSentAt).getTime())} since the last message with the user`);
  } else {
    parts.push("conversation started");
  }
  return parts.join(" — ");
}

/** Opening bracket computed directly from a profile's transcript. */
export async function transcriptWhen(dataDir: string, agentId: string, now: Date = new Date()): Promise<string> {
  // A scheduled run is not a conversation: it opens from the user's last message,
  // and says so instead of claiming that a conversation started.
  const bracket = (previous: string | undefined): string => openingWhen(previous, now)
    .replace("conversation started", "no earlier message with the user");
  try {
    return bracket(await lastContactAt(dataDir, agentId));
  } catch {
    return bracket(undefined);
  }
}
