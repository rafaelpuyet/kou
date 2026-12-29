import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { Turns } from "./antigravity-history.js";
import { claudeTurns, splitTurns } from "./claude-history.js";

export type PromptBlock = { type: string } & Record<string, unknown>;

const PDF_NOTE = "[An attached PDF cannot be shown to this model.]";

/** What this model cannot take is told in its place. */
function shown(block: PromptBlock): PromptBlock {
  if (block.type === "document") return { type: "text", text: PDF_NOTE };
  return Array.isArray(block["content"]) ? { ...block, content: block["content"].map(shown) } : block;
}

export function conversationOf(messages: LanguageModelV4Prompt): { past: Turns; now: PromptBlock[] } {
  const { past, now } = splitTurns(claudeTurns(messages, (name) => name));
  return { past: past.map(({ role, content }) => ({ role, content: content.map(shown) })), now: now.map(shown) };
}

/** As a document, so a path after @ or a word after / is not taken as an order to the client. */
const document = (name: string, text: string): PromptBlock =>
  ({ type: "resource", resource: { uri: `kou://${name}`, mimeType: "text/plain", text } });

/** `past` goes along as text only when the client could not open it as its own. */
export function promptOf(now: PromptBlock[], past: Turns = []): PromptBlock[] {
  const images: PromptBlock[] = [];
  const named = (block: PromptBlock): PromptBlock => {
    if (block.type === "image") {
      const { media_type: mimeType, data } = block["source"] as { media_type: string; data: string };
      images.push({ type: "image", mimeType, data });
      return { type: "text", text: `[Image ${images.length}]` };
    }
    return Array.isArray(block["content"]) ? { ...block, content: block["content"].map(named) } : block;
  };
  // One line of JSON per turn: nothing said inside one can pass for another.
  const earlier = past.map(({ role, content }) => JSON.stringify({ role, content: content.map(named) }));
  const asked = now.map((block) => String(named(block)["text"] ?? "")).join("\n\n");
  return [
    ...(earlier.length > 0 ? [document("earlier-conversation", earlier.join("\n"))] : []),
    document("new-message", asked),
    ...images.flatMap((image, index) => [{ type: "text", text: `Image ${index + 1}:` }, image]),
  ];
}
