import { asObject, list, num, str, toEpoch } from "./parse";

export interface CallTurn {
  role: string;
  text: string;
  at: number;
  tool: string;
  detail: string;
}

/** Something sent during a call: `id` is its message in the chat. */
export interface CallReference {
  id: number;
  kind: string;
  at: number;
  title: string;
}

export interface CallLiveEvent {
  type: string;
  text: string;
  delta: string;
  data: string;
  format: string;
  message: string;
  id: string;
  tool: string;
  detail: string;
  at: number;
  callId: string;
  /** Everything so far, when the device comes back to its call. */
  turns: CallTurn[] | null;
  messages: { id: string; text: string }[];
}

export function parseCallLiveEvent(raw: unknown): CallLiveEvent {
  const json = asObject(raw);
  return {
    type: str(json.type),
    text: str(json.text),
    delta: str(json.delta),
    data: str(json.data),
    format: str(json.format),
    message: str(json.message),
    id: str(json.id),
    tool: str(json.tool),
    detail: str(json.detail),
    at: toEpoch(json.at),
    callId: str(json.callId),
    turns: Array.isArray(json.turns) ? json.turns.map(parseCallTurn) : null,
    messages: list(json.messages)
      .map((item) => asObject(item))
      .map((item) => ({ id: str(item.id), text: str(item.text) })),
  };
}

export function parseCallReference(raw: unknown): CallReference {
  const json = asObject(raw);
  return { id: num(json.id), kind: str(json.kind), at: toEpoch(json.at), title: str(json.title) };
}

export function parseCallTurn(raw: unknown): CallTurn {
  const json = asObject(raw);
  return {
    role: str(json.role, "assistant"),
    text: str(json.text),
    at: toEpoch(json.at),
    tool: str(json.tool),
    detail: str(json.detail),
  };
}
