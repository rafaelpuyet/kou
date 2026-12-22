import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mediaType } from "../media-type.js";
import { clipWords, oneLine } from "../text.js";

type AudioAttachment = { path: string; mime: string; name: string };
/** `routine` names the job that sent a `message`, so a reader can tell its own notices from the
 * person's answers. */
export type ConversationEntry =
  | { kind: "user"; text: string; attachment?: AudioAttachment; at: string }
  | { kind: "message"; text: string; media?: string[]; at: string; routine?: string }
  | { kind: "progress"; text: string; tool: string; detail?: string; at: string };

type Row = { name?: string | null; role: string; content: string; at: string; raw?: string | null };
type ToolPart = {
  type: string;
  toolName: string;
  toolCallId: string;
  input?: unknown;
  output?: unknown;
};
type ToolCall = { name: string; id?: string; input?: unknown };

const ROUTINE_DELIVERY = /^\[routine:([^\]\s]+)[^\]]*\]\s*(?:Delivered to user|Queued for delivery):\s*/i;
const STAMP = /^\[[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}\]\s*/;
const USER_AUDIO = /^\[audio ([^\r\n]+?) (?:\(transcribed\)\]: (.*)|\(untranscribed\)\](?: (.*))?)$/s;
// One message can carry several markers: an annotated capture plus its voice note, for example.
const USER_MARKER =
  /\[file ([^\r\n]+?) \(([^\r\n)]+)\)\]|\[audio ([^\r\n]+?) \(transcribed\)\]:[ \t]*|\[audio ([^\r\n]+?) \(untranscribed\)\][ \t]*/g;

export function readUserAudio(text: string): { text: string; attachment: AudioAttachment } | undefined {
  const match = USER_AUDIO.exec(text);
  if (match === null) return undefined;
  const [, path, transcript, caption] = match;
  return { text: transcript ?? caption ?? "", attachment: { path, mime: mediaType(path), name: basename(path) } };
}

export function readUserAttachments(
  text: string,
): { text: string; attachments: AudioAttachment[] } | undefined {
  USER_MARKER.lastIndex = 0;
  const attachments: AudioAttachment[] = [];
  let rest = "";
  let last = 0;
  for (const match of text.matchAll(USER_MARKER)) {
    const index = match.index ?? 0;
    rest += text.slice(last, index);
    last = index + match[0].length;
    if (match[1] !== undefined) {
      attachments.push({
        path: match[1],
        mime: match[2] ?? mediaType(match[1]),
        name: basename(match[1]),
      });
    } else {
      const path = match[3] ?? match[4] ?? "";
      if (path !== "") attachments.push({ path, mime: mediaType(path), name: basename(path) });
    }
  }
  if (attachments.length === 0) return undefined;
  rest += text.slice(last);
  return {
    text: rest
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    attachments,
  };
}

export function readUserAttachment(text: string): { text: string; attachment: AudioAttachment } | undefined {
  const parsed = readUserAttachments(text);
  if (parsed === undefined) return undefined;
  const attachment =
    parsed.attachments.find((item) => item.mime.toLowerCase().startsWith("audio/")) ?? parsed.attachments[0];
  return attachment === undefined ? undefined : { text: parsed.text, attachment };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function parse(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (raw == null) return undefined;
  try {
    return object(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function toolParts(raw: Row["raw"], type: string): ToolPart[] {
  const content = parse(raw)?.content;
  if (!Array.isArray(content)) return [];
  return (content as ToolPart[]).filter((part) => part?.type === type);
}

function toolCalls(row: Row, text: string): ToolCall[] {
  if (row.raw != null) {
    return toolParts(row.raw, "tool-call").map(({ toolName, toolCallId, input }) => ({
      name: toolName,
      id: toolCallId,
      input,
    }));
  }
  const name = /^\[tool:([^\]\s]+)\]$/.exec(text)?.[1];
  return name === undefined ? [] : [{ name }];
}

function resultValue(result: unknown): Record<string, unknown> | undefined {
  const value = object(result);
  return value?.type === "json" ? object(value.value) : value;
}

function progress(
  tool: string,
  result: Record<string, unknown> | undefined,
  at: string,
): ConversationEntry {
  const value = [result?.command, result?.query, result?.path].find(
    (field): field is string => typeof field === "string" && field.trim() !== "",
  );
  const detail = value === undefined ? undefined : clipWords(oneLine(value), 60);
  return { kind: "progress", text: "", tool, at, ...(detail === undefined ? {} : { detail }) };
}

function readToolStep(
  calls: ToolCall[],
  result: Row | undefined,
  at: string,
  pending: Pending,
): ConversationEntry[] {
  // The flat transcript can pair only adjacent rows. Structured calls carry their own identity.
  const parts = toolParts(result?.raw, "tool-result");
  const flat = calls.length === 1 && result?.raw == null ? parse(result?.content) : undefined;
  return calls.flatMap((call) => {
    const output =
      flat ??
      parts.find((part) => part.toolCallId === call.id && part.toolName === call.name)?.output;
    const value = resultValue(output);
    if (call.name !== "send_message") return [progress(call.name, value, at)];
    if (value?.delivered !== true) return [];
    // What the person saw is the send text, not what stays in the transcript: the server
    // trims and reformats on save, and that is why history looked different from the channel.
    const input = object(call.input);
    if (Array.isArray(input?.bubbles)) {
      pending.sent = false;
      return input.bubbles.flatMap((raw: unknown): ConversationEntry[] => {
        const bubble = object(raw);
        const text = typeof bubble?.text === "string" ? bubble.text : "";
        const media = Array.isArray(bubble?.media) ? bubble.media.filter((path): path is string => typeof path === "string") : [];
        if (text === "" && media.length === 0) return [];
        return [{ kind: "message", text, at, ...(media.length > 0 ? { media } : {}) }];
      });
    }
    const sent = input?.text;
    if (typeof sent === "string" && sent.trim() !== "") {
      pending.sent = false;
      return [{ kind: "message", text: sent.trim(), at }];
    }
    // Without text in the send (audio, file or old row) the turn stays open for the
    // next model text.
    pending.sent = true;
    return [];
  });
}

function isControl(text: string): boolean {
  return text.startsWith("[") || text === "Closed." || text === "Turn closed.";
}

/** A delivered send opens the turn: the first model text is what went out. */
type Pending = { sent: boolean };

/**
 * If the raw data carries a text part it is a reply; if it only carries reasoning, it is not shown.
 * `undefined` when there is no raw data to look at (old rows).
 */
function hasVisibleText(row: Row): boolean | undefined {
  if (row.raw == null) return undefined;
  const parts = parse(row.raw)?.content;
  if (!Array.isArray(parts)) return undefined;
  return (parts as Array<{ type?: string; text?: unknown }>).some(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.trim() !== "",
  );
}

function* withNext(rows: Iterable<Row>): Generator<[Row, Row | undefined]> {
  let previous: Row | undefined;
  for (const row of rows) {
    if (previous !== undefined) yield [previous, row];
    previous = row;
  }
  if (previous !== undefined) yield [previous, undefined];
}

function visibleEntries(rows: Iterable<Row>): ConversationEntry[] {
  const entries: ConversationEntry[] = [];
  const pending: Pending = { sent: false };
  for (const [row, next] of withNext(rows)) {
    // Named rows are harness-injected turns (voice, routines, approvals), never the person's.
    if (row.name?.trim()) continue;
    const text = row.content.trim().replace(STAMP, "");
    if (row.role === "assistant") {
      const calls = toolCalls(row, text);
      if (calls.length > 0) {
        entries.push(
          ...readToolStep(calls, next?.role === "tool" ? next : undefined, row.at, pending),
        );
        continue;
      }
      if (text === "") continue;
      if (isControl(text)) {
        pending.sent = false;
        continue;
      }
      // Raw data distinguishes a reply (`text`) from private reasoning (`reasoning`). Without raw
      // data, old rows are not shown: when in doubt, private reasoning stays private.
      const visible = hasVisibleText(row);
      if (pending.sent && visible === true) {
        entries.push({ kind: "message", text, at: row.at });
        pending.sent = false;
      }
      continue;
    }
    if (row.role === "tool") continue;
    pending.sent = false;
    if (row.role !== "user") continue;
    const attachment = readUserAttachment(text);
    if (attachment !== undefined) {
      entries.push({ kind: "user", at: row.at, ...attachment });
      continue;
    }
    const delivery = ROUTINE_DELIVERY.exec(text);
    const body = text.replace(ROUTINE_DELIVERY, "");
    if (body !== "" && !isControl(body)) {
      const routine = delivery?.[1]?.trim() ?? "";
      entries.push({
        kind: body === text ? "user" : "message",
        text: body,
        at: row.at,
        ...(routine !== "" ? { routine } : {}),
      });
    }
  }
  return entries;
}

export function readConversation(
  dataDir: string,
  agentId: string,
  limit: number,
): ConversationEntry[] {
  const count = Math.floor(limit);
  if (!(count > 0)) return [];
  const path = join(dataDir, "kou.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // Older session databases predate the optional raw payload.
    const rows = db
      .prepare("SELECT * FROM messages WHERE agent = ? ORDER BY id")
      .iterate(agentId) as Iterable<Row>;
    return visibleEntries(rows)
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-count);
  } finally {
    db.close();
  }
}
