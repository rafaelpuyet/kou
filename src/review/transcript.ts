import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import { toTranscriptMessage } from "../llm/messages.js";
import { redact } from "../logger.js";
import { appendMessages, type TranscriptMessage } from "../session/store.js";

/** Keep reviewer evidence separate from the conversation and its context window. */
export function reviewTranscript(dataDir: string, source: string | undefined, model: string, reason: string) {
  const id = "review-" + randomUUID();
  let started = false;
  return async (messages: ModelMessage[]) => {
    const rows: TranscriptMessage[] = [];
    if (!started) rows.push({ role: "system", content: redact(JSON.stringify({ source, model, reason })) });
    for (const message of messages) {
      if (message.role !== "assistant" && message.role !== "tool") continue;
      const row = toTranscriptMessage(message);
      rows.push({ role: row.role, content: redact(row.content), raw: JSON.stringify(
        JSON.parse(row.raw!), (key,value) => {
          if (/^(authorization|password|secret|token|api[_-]?key|cookie)$/i.test(key)) return "[REDACTED]";
          return typeof value === "string" ? redact(value) : value;
        },
      ) });
    }
    await appendMessages(dataDir, id, rows);
    started = true;
  };
}
