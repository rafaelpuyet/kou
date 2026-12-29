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

/** An open client, what it was asked last and what it answered. */
export interface Held {
  session: NativeSession;
  prompt: LanguageModelV4Prompt;
  said: Said;
  /** The person cut it: the history may not have what it was answering. */
  cut?: boolean;
}

const parked = new Map<string, Held & { late: NodeJS.Timeout }>();

const CHAT = "chat:";

/** Names a logical conversation with one model, prompt and tools. Undefined for a loose call. */
export function placeOf(...identity: unknown[]): string | undefined {
  const key = currentProviderSessionKey();
  if (key === undefined) return undefined;
  return (key.startsWith(CHAT) ? CHAT : "") + createHash("sha256").update(JSON.stringify([key, ...identity])).digest("hex");
}

function take(place: string): Held | undefined {
  const found = parked.get(place);
  clearTimeout(found?.late);
  parked.delete(place);
  return found;
}

/** A chat goes on after the person interrupts it. */
export const comesBack = (place: string | undefined): place is string => place?.startsWith(CHAT) === true;

/** Only a chat comes back with more. False when there is nothing to wait for. */
export function park(place: string, held: Held): boolean {
  if (!comesBack(place) || held.session.resume === undefined) return false;
  take(place)?.session.close();
  const late = setTimeout(() => take(place)?.session.close(), IDLE_MS);
  late.unref();
  parked.set(place, { ...held, late });
  const [oldest] = parked.keys();
  if (parked.size > MAX_OPEN && oldest !== undefined) take(oldest)?.session.close();
  return true;
}

const inputOf = (input: unknown): unknown => {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input || "{}") as unknown; } catch { return input; }
};

interface Added { results: NativeToolResult[]; messages: LanguageModelV4Prompt }

/** What the client has not seen yet, when the request is exactly its conversation and new messages.
 *  A last request without tools, such as a summary, and a chat that was cut may leave out the last answer: the client keeps it. */
function newIn(prompt: LanguageModelV4Prompt, held: Held, last: boolean): Added | undefined {
  const { length } = held.prompt;
  if (!isDeepStrictEqual(prompt.slice(0, length), held.prompt)) return undefined;
  const messages = prompt.slice(length).filter((message) => message.role === "user");
  if (messages.length === 0 || !prompt.slice(-messages.length).every((message) => message.role === "user")) return undefined;
  const [answer, ...between] = prompt.slice(length, -messages.length);
  if (answer === undefined && (last || held.cut === true)) {
    const value = held.cut === true ? "[interrupted: it is not known whether this finished]" : "[the turn ended here]";
    return { messages, results: held.said.calls.map(({ id }) => ({ id, output: { type: "text", value } })) };
  }
  if (answer?.role !== "assistant") return undefined;
  const text = answer.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
  const calls = answer.content.flatMap((part) => part.type === "tool-call" ? [[part.toolCallId, part.toolName, inputOf(part.input)]] : []);
  if (text.trim() !== held.said.text.trim() || !isDeepStrictEqual(calls, held.said.calls.map(({ id, name, input }) => [id, name, inputOf(input)]))) return undefined;
  const results = between.flatMap((message) => message.role === "tool" ? message.content : [])
    .flatMap((part) => part.type === "tool-result" ? [{ id: part.toolCallId, output: part.output }] : []);
  return results.length === calls.length && held.said.calls.every(({ id }) => results.some((result) => result.id === id)) ? { results, messages } : undefined;
}

/** True once the client is on its way with what is new. */
export function resumeHeld(held: Held, prompt: LanguageModelV4Prompt, last: boolean): boolean {
  const added = newIn(prompt, held, last);
  return added !== undefined && held.session.resume?.(added.messages, added.results) === true;
}

/** The client of this chat, already on its way with what is new. */
export function resumeParked(place: string, prompt: LanguageModelV4Prompt, last: boolean): NativeSession | undefined {
  const held = take(place);
  if (held === undefined || resumeHeld(held, prompt, last)) return held?.session;
  held.session.close();
  return undefined;
}
