import { readUserAttachments } from "../../session/conversation.js";
import { callAudioPath } from "../call/recording.js";
import type { PushAttachment, PushEvent, PushTodo } from "./queue.js";

export function sanitizeTodo(value: unknown): PushTodo | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { id?: unknown; title?: unknown; due?: unknown };
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  if (id === "" || title === "") return undefined;
  const due = typeof record.due === "string" && record.due.trim() !== "" ? record.due.trim() : undefined;
  return { id, title, ...(due !== undefined ? { due } : {}) };
}

export function restoreUserAttachments(event: PushEvent): PushEvent {
  if (event.kind !== "user") return event;
  const parsed = readUserAttachments(event.text);
  if (parsed === undefined) return event;
  const attachments = event.attachments ?? parsed.attachments;
  return {
    ...event,
    text: parsed.text,
    attachments,
    ...(attachments.length === 1 ? { attachment: event.attachment ?? attachments[0] } : {}),
  };
}

const REPLY_MAX_CHARS = 4000;

function attachmentLine(attachment: PushAttachment): string {
  const label = attachment.mime.toLowerCase().startsWith("audio/") ? "Audio" : "Attachment";
  return `${label}: ${attachment.path} (${attachment.mime}, ${attachment.name})`;
}

/** Renders the content of a chat event so the model can read what the owner replied to. */
export function describeReplyEvent(event: PushEvent, dataDir: string): string | undefined {
  const lines: string[] = [];
  let author = "Kou";
  let kind: string = event.kind;
  switch (event.kind) {
    case "message": {
      if (event.text.trim() !== "") lines.push(`Text: ${event.text.trim()}`);
      const attachments =
        event.attachments ?? (event.attachment !== undefined ? [event.attachment] : []);
      for (const attachment of attachments) lines.push(attachmentLine(attachment));
      if (event.buttons !== undefined && event.buttons.length > 0) {
        lines.push(`Buttons: ${event.buttons.map((button) => button.text).join(" | ")}`);
      }
      break;
    }
    case "user": {
      author = "User";
      const parsed = readUserAttachments(event.text);
      const attachments =
        event.attachments ?? parsed?.attachments ?? (event.attachment !== undefined ? [event.attachment] : []);
      const text = (parsed?.text ?? event.text).trim();
      if (attachments.length > 0) {
        kind = attachments.some((item) => item.mime.toLowerCase().startsWith("audio/")) ? "audio" : "file";
        if (text !== "") {
          lines.push(`${kind === "audio" ? "Transcription" : "Caption"}: ${text}`);
        }
        for (const attachment of attachments) lines.push(attachmentLine(attachment));
      } else {
        kind = "message";
        lines.push(`Text: ${text}`);
      }
      if (event.todo !== undefined) {
        lines.push(`Task: ${event.todo.title} (${event.todo.id}${event.todo.due !== undefined ? `, due ${event.todo.due}` : ""})`);
      }
      break;
    }
    case "notice":
      lines.push(`Notice: ${event.text}`);
      break;
    case "question":
      lines.push(`Question: ${event.question}`);
      if (event.options.length > 0) lines.push(`Options: ${event.options.join(" | ")}`);
      break;
    case "view":
      lines.push(`Title: ${event.title}`);
      lines.push(`Format: ${event.format}`);
      if (event.code.trim() !== "") lines.push(`Content:\n${event.code}`);
      break;
    case "call": {
      lines.push(`Duration: ${event.durationSeconds}s`);
      const audio = event.callId !== undefined ? callAudioPath(dataDir, event.callId) : undefined;
      if (audio !== undefined) lines.push(`Audio: ${audio}`);
      if (event.turns.length > 0) {
        lines.push("Transcript:");
        for (const turn of event.turns) {
          const speaker = turn.role === "tool" ? turn.tool : turn.role === "user" ? "User" : "Kou";
          lines.push(`${speaker}: ${turn.text}`);
        }
      }
      break;
    }
    case "approval":
      lines.push(`Approval request: ${event.text}`);
      if (event.options.length > 0) {
        lines.push(`Options: ${event.options.map((option) => option.text).join(" | ")}`);
      }
      break;
    case "error":
      lines.push(`Error: ${event.message}`);
      break;
    default:
      return undefined;
  }
  const header = `[Message #${event.id} · from ${author} · ${kind}]`;
  const joined = lines.join("\n").trim();
  if (joined === "") return header;
  const body = joined.length > REPLY_MAX_CHARS ? `${joined.slice(0, REPLY_MAX_CHARS)}…` : joined;
  return `${header}\n${body}`;
}

export function isRetiredDraftApproval(event: Extract<PushEvent, { kind: "user" }>): boolean {
  const draftId = (event as { approvedDraftId?: unknown }).approvedDraftId;
  return draftId !== undefined || (!event.literalText && event.text.trimStart().startsWith("[draft approved]"));
}

export function phoneEvent(event: PushEvent): unknown {
  if (event.kind === "reaction") return { ...event, at: new Date(event.at).toISOString() };
  if (event.kind === "approval") {
    const { tool: _tool, args: _args, recovery: _recovery, ...visible } = event;
    return visible;
  }
  if (event.kind === "approval-done" && event.side !== "once") {
    return { ...event, side: "no" };
  }
  if (event.kind === "question-done") {
    const { id: _cursor, at: _at, questionId, ...done } = event;
    return { ...done, id: questionId };
  }
  if (event.kind === "user") {
    const { deliveryHash: _hash, literalText: _literal, ...visible } = event;
    return restoreUserAttachments(visible);
  }
  return restoreUserAttachments(event);
}

