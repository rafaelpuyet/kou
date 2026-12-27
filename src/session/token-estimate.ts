import { createRequire } from "node:module";

const CHARS_PER_TOKEN = 4;

type CountTokens = typeof import("gpt-tokenizer").countTokens;

/** Loaded on first use: the tokenizer is heavy and most turns never need it. */
let lazyCountTokens: CountTokens | undefined;
function loadCountTokens(): CountTokens {
  lazyCountTokens ??= createRequire(import.meta.url)("gpt-tokenizer").countTokens as CountTokens;
  return lazyCountTokens;
}

/** Cheap 32-bit hash so the cache key does not retain whole texts (the system prompt is KBs). */
function cheapHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

const TOKEN_CACHE = new Map<string, number>();
const TOKEN_CACHE_MAX = 500;

/** Real BPE count (gpt-tokenizer), correct for CJK/Cyrillic unlike chars/4, falling back to
 * the ratio on error. Memoized by (length, hash): the same system prompt and tool schemas are
 * re-estimated every turn, and BPE encoding is synchronous work on the event loop. */
export function estimateTokens(text: unknown): number {
  if (typeof text !== "string") return 0;
  if (text.length === 0) return 0;
  const key = `${text.length}:${cheapHash(text)}`;
  const cached = TOKEN_CACHE.get(key);
  if (cached !== undefined) return cached;
  let n: number;
  try {
    n = loadCountTokens()(text);
  } catch {
    n = Math.ceil(text.length / CHARS_PER_TOKEN);
  }
  if (TOKEN_CACHE.size >= TOKEN_CACHE_MAX) TOKEN_CACHE.clear();
  TOKEN_CACHE.set(key, n);
  return n;
}

export interface EstimableMessage {
  role?: string;
  content?: unknown;
  raw?: string;
}

export function estimateMessagesTokens(messages: Array<EstimableMessage>): number {
  try {
    let total = 0;
    for (const m of messages ?? []) {
      if (typeof m?.raw === "string" && m.raw !== "") {
        // Count the full wire envelope, tool-call arguments included.
        total += estimateTokens(m.raw) + 4;
        continue;
      }
      total += estimateTokens(m?.role) + estimateTokens(typeof m?.content === "string" ? m.content : "") + 4;
    }
    return total;
  } catch {
    return 0;
  }
}

/** Messages as a model receives them. Encoded media is charged by the provider per item, never per character. */
export function estimateModelTokens(messages: readonly unknown[]): number {
  return messages.reduce<number>((total, message) => total + estimateTokens(JSON.stringify(message, (_key, value: unknown) =>
    value instanceof Uint8Array || (typeof value === "string" && value.length > 20_000 && !/\s/.test(value.slice(0, 2_000)))
      ? "[media]" : value)), 0);
}

/** Serializes a tool parameter schema so its tokens can be counted; one that cannot be
 * serialized contributes nothing rather than breaking the estimate. */
function schemaText(schema: unknown): string {
  if (typeof schema === "string") return schema;
  try {
    return JSON.stringify(schema) ?? "";
  } catch {
    return "";
  }
}

/** Description text, the parameter JSON schema, plus a fixed per-tool envelope overhead. */
export function estimateToolsTokens(tools: unknown): number {
  if (tools === null || typeof tools !== "object") return 0;
  let total = 0;
  for (const t of Object.values(tools as Record<string, unknown>)) {
    if (t === null || typeof t !== "object") continue;
    const rec = t as { description?: unknown; inputSchema?: unknown; parameters?: unknown };
    const desc = rec.description;
    total += 80 + (typeof desc === "string" ? estimateTokens(desc) : 0);
    const schema = rec.inputSchema ?? rec.parameters;
    if (schema !== undefined && schema !== null) total += estimateTokens(schemaText(schema));
  }
  return total;
}
