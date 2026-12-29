// Rewrites the neutral history as the transcript that Claude Code resumes from.
import { randomUUID } from "node:crypto";
import type { LanguageModelV4FilePart, LanguageModelV4Message, LanguageModelV4Prompt, LanguageModelV4ToolResultOutput } from "@ai-sdk/provider";

type Block = { type: string } & Record<string, unknown>;
interface Turn { role: "user" | "assistant"; content: Block[] }

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const IMAGE_MARKS = [["iVBORw0KGgo", "image/png"], ["/9j/", "image/jpeg"], ["R0lGOD", "image/gif"], ["UklGR", "image/webp"]] as const;
const CONTINUE = "Continue from the results above.";

export const text = (value: string): Block => ({ type: "text", text: value });

function base64Of(file: Pick<LanguageModelV4FilePart, "data">): string | undefined {
  if (file.data.type !== "data") return undefined;
  const { data } = file.data;
  return typeof data === "string" ? data : Buffer.from(data).toString("base64");
}

/** An image the client can send, or nothing. */
export function imageOf(file: Pick<LanguageModelV4FilePart, "data" | "mediaType">): { data: string; mediaType: string } | undefined {
  const data = base64Of(file);
  if (data === undefined || !file.mediaType.startsWith("image")) return undefined;
  const mediaType = IMAGE_MARKS.find(([mark]) => data.startsWith(mark))?.[1] ?? file.mediaType;
  return IMAGE_TYPES.includes(mediaType) ? { data, mediaType } : undefined;
}

export function fileText(file: Pick<LanguageModelV4FilePart, "data" | "mediaType" | "filename">): string {
  if (file.data.type === "text") return file.data.text;
  const data = file.mediaType.startsWith("text/") ? base64Of(file) : undefined;
  if (data !== undefined) return Buffer.from(data, "base64").toString("utf8");
  return `[Attached file ${file.filename ?? ""} (${file.mediaType}) cannot be shown to this model.]`.replace("  ", " ");
}

function fileBlock(file: Pick<LanguageModelV4FilePart, "data" | "mediaType" | "filename">): Block {
  const image = imageOf(file);
  if (image !== undefined) return { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } };
  const pdf = file.mediaType === "application/pdf" ? base64Of(file) : undefined;
  if (pdf !== undefined) return { type: "document", source: { type: "base64", media_type: file.mediaType, data: pdf } };
  return text(fileText(file));
}

export function outputText(output: Exclude<LanguageModelV4ToolResultOutput, { type: "content" }>): string {
  if (output.type === "text" || output.type === "error-text") return output.value;
  if (output.type === "execution-denied") return output.reason ?? "The person did not allow this call.";
  return JSON.stringify(output.value);
}

export function isFailure(output: LanguageModelV4ToolResultOutput): boolean {
  return output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied";
}

function outputBlocks(output: LanguageModelV4ToolResultOutput): Block[] {
  if (output.type !== "content") return [text(outputText(output))].filter(hasContent);
  return output.value.flatMap((part) => part.type === "text" ? [text(part.text)] : part.type === "file" ? [fileBlock(part)] : []).filter(hasContent);
}

const hasContent = (block: Block): boolean => block.type !== "text" || String(block["text"]).trim() !== "";

/** `toolName` gives the client's name of a tool; without tools the calls are told as text. */
export function claudeTurns(messages: LanguageModelV4Prompt, toolName: ((name: string) => string) | undefined): Turn[] {
  const turns: Turn[] = [];
  const used = new Set<string>();
  /** The harness never sends a call without its result. */
  const open = new Map<string, string>();

  const add = (role: Turn["role"], content: Block[]): void => {
    if (content.length === 0) return;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...content);
    else turns.push({ role, content });
  };
  const idFor = (id: string): string => {
    const clean = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || "call";
    let unique = clean;
    for (let n = 2; used.has(unique); n += 1) unique = `${clean}_${n}`;
    used.add(unique);
    return unique;
  };

  const assistant = (message: Extract<LanguageModelV4Message, { role: "assistant" }>): void => {
    const said: Block[] = [];
    const calls: Block[] = [];
    for (const part of message.content) {
      if (part.type === "text") said.push(text(part.text));
      if (part.type !== "tool-call") continue;
      if (toolName === undefined) {
        said.push(text(`[Called ${part.toolName} with ${JSON.stringify(part.input ?? {})}]`));
        continue;
      }
      const id = idFor(part.toolCallId);
      open.set(part.toolCallId, id);
      const input = typeof part.input === "object" && part.input !== null && !Array.isArray(part.input) ? part.input : { input: part.input };
      calls.push({ type: "tool_use", id, name: toolName(part.toolName), input });
    }
    add("assistant", [...said.filter(hasContent), ...calls]);
  };

  const results = (message: Extract<LanguageModelV4Message, { role: "tool" }>): void => {
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const id = open.get(part.toolCallId);
      const content = outputBlocks(part.output);
      add("user", id === undefined
        ? [text(`[Result of ${part.toolName}]`), ...content]
        : [{ type: "tool_result", tool_use_id: id, content, ...(isFailure(part.output) ? { is_error: true } : {}) }]);
    }
  };

  for (const message of messages) {
    if (message.role === "tool") results(message);
    else if (message.role === "assistant") assistant(message);
    else if (message.role === "user") {
      add("user", message.content.map((part) => part.type === "text" ? text(part.text) : fileBlock(part)).filter(hasContent));
    }
  }
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: [text("[Earlier conversation]")] });
  return turns;
}

/** What the client reads as its past, and what it is asked now. */
export function splitTurns(turns: Turn[]): { past: Turn[]; now: Block[] } {
  const last = turns.at(-1);
  if (last?.role !== "user") return { past: turns, now: [text(CONTINUE)] };
  const settled = last.content.filter((block) => block.type === "tool_result");
  if (settled.length === 0) return { past: turns.slice(0, -1), now: last.content };
  const asked = last.content.filter((block) => block.type !== "tool_result");
  return { past: [...turns.slice(0, -1), { role: "user", content: settled }], now: asked.length > 0 ? asked : [text(CONTINUE)] };
}

export function transcriptOf(past: Turn[], run: { sessionId: string; cwd: string; model: string; version: string }): string {
  const timestamp = new Date().toISOString();
  let parentUuid: string | null = null;
  return past.map(({ role, content }) => {
    const uuid = randomUUID();
    const message = role === "user" ? { role, content } : {
      id: `msg_${uuid.replaceAll("-", "")}`,
      type: "message",
      role,
      model: run.model,
      content,
      stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    const line = JSON.stringify({
      parentUuid, isSidechain: false, userType: "external", cwd: run.cwd, sessionId: run.sessionId, version: run.version, gitBranch: "",
      type: role, uuid, timestamp, message,
    });
    parentUuid = uuid;
    return `${line}\n`;
  }).join("");
}
