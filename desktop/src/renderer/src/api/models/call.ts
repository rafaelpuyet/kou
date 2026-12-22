import { asObject, list, str, toEpoch } from "./parse";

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
    messages: list(json.messages)
      .map((item) => asObject(item))
      .map((item) => ({ id: str(item.id), text: str(item.text) })),
  };
}
