// Neutral history to the raw items the client keeps as its own conversation.
import type { LanguageModelV4FilePart, LanguageModelV4Prompt, LanguageModelV4ToolResultOutput } from "@ai-sdk/provider";

type Content = { type: "input_text" | "output_text"; text: string } | { type: "input_image"; image_url: string };
export type HistoryItem =
  | { type: "message"; role: "user" | "assistant"; content: Content[] }
  | { type: "function_call"; name: string; arguments: string; call_id: string }
  | { type: "function_call_output"; call_id: string; output: Content[] };
export type TurnInput = { type: "text"; text: string; text_elements: [] } | { type: "image"; url: string };
export type ToolContent = { type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string };

const NO_RESULT = "[no result: the call was interrupted]";

function fileContent(file: Pick<LanguageModelV4FilePart, "data" | "mediaType" | "filename">): Content {
  const { data, mediaType } = file;
  if (data.type === "text") return { type: "input_text", text: data.text };
  if (/^image(\/|$)/.test(mediaType)) {
    if (data.type === "url") return { type: "input_image", image_url: data.url.href };
    if (data.type === "data") {
      const base64 = typeof data.data === "string" ? data.data : Buffer.from(data.data).toString("base64");
      const type = /^image\/[\w.+-]+$/.test(mediaType) ? mediaType : "image/png";
      return { type: "input_image", image_url: base64.startsWith("data:") ? base64 : `data:${type};base64,${base64}` };
    }
  }
  return { type: "input_text", text: `[attached file not shown: ${[file.filename, mediaType].filter(Boolean).join(", ")}]` };
}

function resultContent(output: LanguageModelV4ToolResultOutput): Content[] {
  const text = (value: string): Content[] => [{ type: "input_text", text: value }];
  switch (output.type) {
    case "text":
    case "error-text": return text(output.value);
    case "json":
    case "error-json": return text(JSON.stringify(output.value));
    case "execution-denied": return text(output.reason ?? "The call was denied.");
    case "content": return output.value.flatMap((part) =>
      part.type === "text" ? text(part.text) : part.type === "file" ? [fileContent(part)] : []);
  }
}

export function toolAnswer(output: LanguageModelV4ToolResultOutput): { success: boolean; contentItems: ToolContent[] } {
  return {
    success: !["error-text", "error-json", "execution-denied"].includes(output.type),
    contentItems: resultContent(output).map((part) =>
      part.type === "input_image" ? { type: "inputImage", imageUrl: part.image_url } : { type: "inputText", text: part.text }),
  };
}

/** Every call keeps exactly one result behind it; a result without its call becomes a plain message. */
export function historyItems(messages: LanguageModelV4Prompt): HistoryItem[] {
  const items: HistoryItem[] = [];
  const used = new Set<string>();
  let open = new Map<string, string>();
  /** Other providers start counting again in every step, and here an id can appear only once. */
  const idFor = (id: string): string => {
    const base = id.slice(0, 60);
    let unique = base;
    for (let n = 2; used.has(unique); n += 1) unique = `${base}_${n}`;
    used.add(unique);
    return unique;
  };
  const say = (role: "user" | "assistant", content: Content[]): void => {
    if (content.length > 0) items.push({ type: "message", role, content });
  };
  const settle = (): void => {
    for (const id of open.values()) items.push({ type: "function_call_output", call_id: id, output: [{ type: "input_text", text: NO_RESULT }] });
    open = new Map();
  };
  const result = (part: { toolCallId: string; toolName: string; output: LanguageModelV4ToolResultOutput }): void => {
    const output = resultContent(part.output);
    const id = open.get(part.toolCallId);
    open.delete(part.toolCallId);
    if (id !== undefined) items.push({ type: "function_call_output", call_id: id, output });
    else say("user", [{ type: "input_text", text: `[result of ${part.toolName}]` }, ...output]);
  };
  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.content) if (part.type === "tool-result") result(part);
      continue;
    }
    settle();
    if (message.role === "user") {
      say("user", message.content.flatMap((part): Content[] =>
        part.type === "file" ? [fileContent(part)] : part.text === "" ? [] : [{ type: "input_text", text: part.text }]));
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text" && part.text !== "") say("assistant", [{ type: "output_text", text: part.text }]);
        else if (part.type === "tool-call" && !open.has(part.toolCallId)) {
          const id = idFor(part.toolCallId);
          open.set(part.toolCallId, id);
          items.push({
            type: "function_call", name: part.toolName, call_id: id,
            arguments: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
          });
        } else if (part.type === "tool-result") result(part);
      }
    }
  }
  settle();
  return items;
}

/** The last message of the person starts the turn. After tool results the turn starts empty and goes on from them. */
export function splitTurn(items: HistoryItem[]): { history: HistoryItem[]; input: TurnInput[] } {
  const last = items.at(-1);
  if (last?.type !== "message" || last.role !== "user") return { history: items, input: [] };
  return {
    history: items.slice(0, -1),
    input: last.content.map((part) =>
      part.type === "input_image" ? { type: "image", url: part.image_url } : { type: "text", text: part.text, text_elements: [] }),
  };
}
