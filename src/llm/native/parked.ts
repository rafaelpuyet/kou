// Clients that keep a chat open between its messages: a new conversation would send all of it again without cache.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { currentProviderSessionKey } from "../provider-fetch.js";
import type { NativeSession, NativeToolResult } from "./client.js";

const IDLE_MS = 30 * 60_000;
/** An idle client can hold some 300 MB. */
const MAX_OPEN = 2;

export interface Said {
  text: string;
  calls: Array<{ id: string; name: string; input: string }>;
}

interface Parked {
  session: NativeSession;
  prompt: LanguageModelV4Prompt;
  said: Said;
  late: NodeJS.Timeout;
}

const parked = new Map<string, Parked>();

/** Only the main conversation of a chat comes back with more: undefined for anything else. */
export function placeOf(...identity: unknown[]): string | undefined {
  const key = currentProviderSessionKey();
  return key?.startsWith("chat:") ? createHash("sha256").update(JSON.stringify([key, ...identity])).digest("hex") : undefined;
}

function take(place: string): Parked | undefined {
  const found = parked.get(place);
  clearTimeout(found?.late);
  parked.delete(place);
  return found;
}

export function park(place: string, session: NativeSession, prompt: LanguageModelV4Prompt, said: Said): void {
  take(place)?.session.close();
  const late = setTimeout(() => take(place)?.session.close(), IDLE_MS);
  late.unref();
  parked.set(place, { session, prompt, said, late });
  const [oldest] = parked.keys();
  if (parked.size > MAX_OPEN && oldest !== undefined) take(oldest)?.session.close();
}

const inputOf = (input: unknown): unknown => {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input || "{}") as unknown; } catch { return input; }
};

/** What the client has not seen yet, when the request is exactly its conversation and new messages of the person. */
function newIn(prompt: LanguageModelV4Prompt, held: Parked): { results: NativeToolResult[]; messages: LanguageModelV4Prompt } | undefined {
  const { length } = held.prompt;
  const answer = prompt[length];
  if (answer?.role !== "assistant" || !isDeepStrictEqual(prompt.slice(0, length), held.prompt)) return undefined;
  const text = answer.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
  const calls = answer.content.flatMap((part) => part.type === "tool-call" ? [[part.toolCallId, part.toolName, inputOf(part.input)]] : []);
  if (text.trim() !== held.said.text.trim() || !isDeepStrictEqual(calls, held.said.calls.map(({ id, name, input }) => [id, name, inputOf(input)]))) return undefined;
  const rest = prompt.slice(length + 1);
  const messages = rest.filter((message) => message.role === "user");
  const results = rest.slice(0, rest.length - messages.length).flatMap((message) => message.role === "tool" ? message.content : [])
    .flatMap((part) => part.type === "tool-result" ? [{ id: part.toolCallId, output: part.output }] : []);
  const whole = messages.length > 0 && rest.slice(-messages.length).every((message) => message.role === "user")
    && results.length === calls.length && held.said.calls.every(({ id }) => results.some((result) => result.id === id));
  return whole ? { results, messages } : undefined;
}

/** The client of this chat, already on its way with what is new. */
export function resumeParked(place: string, prompt: LanguageModelV4Prompt): NativeSession | undefined {
  const held = take(place);
  if (held === undefined) return undefined;
  const added = newIn(prompt, held);
  if (added !== undefined && held.session.resume?.(added.messages, added.results) === true) return held.session;
  held.session.close();
  return undefined;
}
