// Antigravity takes no earlier conversation, so it reads it together with the new message.
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { claudeTurns, splitTurns } from "./claude-history.js";

export type PromptBlock = { type: string } & Record<string, unknown>;

const textOf = (block: PromptBlock): string => typeof block["text"] === "string" ? block["text"] : "";

/** As a document, so a path after @ or a word after / is not taken as an order to the client. */
const document = (name: string, text: string): PromptBlock =>
  ({ type: "resource", resource: { uri: `kou://${name}`, mimeType: "text/plain", text } });

export function promptOf(messages: LanguageModelV4Prompt): PromptBlock[] {
  const images: PromptBlock[] = [];
  const shown = (block: PromptBlock): PromptBlock => {
    if (block.type === "image") {
      const { media_type: mimeType, data } = block["source"] as { media_type: string; data: string };
      images.push({ type: "image", mimeType, data });
      return { type: "text", text: `[Image ${images.length}]` };
    }
    if (block.type === "document") return { type: "text", text: "[An attached PDF cannot be shown to this model.]" };
    return Array.isArray(block["content"]) ? { ...block, content: block["content"].map(shown) } : block;
  };
  const { past, now } = splitTurns(claudeTurns(messages, (name) => name));
  // One line of JSON per turn: nothing said inside one can pass for another.
  const earlier = past.map(({ role, content }) => JSON.stringify({ role, content: content.map(shown) }));
  const asked = now.map((block) => textOf(shown(block))).join("\n\n");
  return [
    ...(earlier.length > 0 ? [document("earlier-conversation", earlier.join("\n"))] : []),
    document("new-message", asked),
    ...images.flatMap((image, index) => [{ type: "text", text: `Image ${index + 1}:` }, image]),
  ];
}
