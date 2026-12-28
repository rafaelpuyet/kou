import type { CallLiveEvent } from "../../api/models";
import { resolveLocale, translate, type MessageKey } from "../../i18n";
import { useAppStore } from "../../store/app";
import { toolDetail, toolLabel } from "../tools";

function currentTranslate(key: MessageKey): string {
  const state = useAppStore.getState();
  const system = state.info?.locale ?? (typeof navigator !== "undefined" ? navigator.language : "en");
  return translate(resolveLocale(state.prefs.language, system), key);
}

function toolLine(tool: string, detail: string): string {
  return [tool ? toolLabel(tool, currentTranslate) : "", toolDetail(tool, detail, currentTranslate)].filter(Boolean).join(" · ");
}

/** The server explains a failed answer in English; the person reads it in the app's language. */
const ERROR_KEYS: Record<string, MessageKey> = {
  "the voice detector could not be loaded": "call.listenFailed",
  "speech was not understood": "call.notUnderstood",
  "The reply could not be played. It is available as text.": "call.replyNotPlayed",
};

export type CallStatus = "idle" | "connecting" | "live" | "ended" | "failed";

export interface CallDevice {
  id: string;
  label: string;
}

export interface CallLine {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  /** On the server's clock, like what is sent to the chat meanwhile. */
  at: number;
}

export interface CallEventState {
  status: CallStatus;
  turns: CallLine[];
  partialText: string;
  partialId: string | null;
  partialAt: number;
  seenIds: string[];
  kouSpeaking: boolean;
  listening: boolean;
  userSpeaking: boolean;
  activeTool: string | null;
  error: string | null;
  voiceReady: boolean;
}

export function initialCallEventState(): CallEventState {
  return {
    status: "idle",
    turns: [],
    partialText: "",
    partialId: null,
    partialAt: 0,
    seenIds: [],
    kouSpeaking: false,
    listening: false,
    userSpeaking: false,
    activeTool: null,
    error: null,
    voiceReady: false,
  };
}

export interface CallEventResult {
  state: CallEventState;
  audio?: string;
  stopAudio?: boolean;
}

function lastAt(state: CallEventState): number {
  return state.turns.at(-1)?.at ?? 0;
}

function flushPartial(state: CallEventState): CallEventState {
  if (!state.partialText.trim()) {
    return state.partialText || state.partialId
      ? { ...state, partialText: "", partialId: null }
      : state;
  }
  const seenIds =
    state.partialId && !state.seenIds.includes(state.partialId)
      ? [...state.seenIds, state.partialId]
      : state.seenIds;
  return {
    ...state,
    turns: [
      ...state.turns,
      {
        id: state.partialId ?? `assistant-${state.turns.length}`,
        role: "assistant",
        text: state.partialText,
        at: state.partialAt || lastAt(state),
      },
    ],
    partialText: "",
    partialId: null,
    seenIds,
  };
}

export function reduceCallEvent(state: CallEventState, event: CallLiveEvent): CallEventResult {
  switch (event.type) {
    case "ready": {
      const status = state.status === "connecting" ? "live" : state.status;
      if (!event.turns) return { state: { ...state, status } };
      return {
        state: {
          ...state,
          status,
          turns: event.turns.map((turn, index) => ({
            id: `earlier-${index}`,
            role: turn.role === "user" || turn.role === "tool" ? turn.role : "assistant",
            text: turn.tool ? toolLine(turn.tool, turn.detail) : turn.text,
            at: turn.at,
          })),
          partialText: "",
          partialId: null,
          activeTool: null,
        },
        stopAudio: true,
      };
    }
    case "voice-ready":
      return { state: { ...state, voiceReady: true } };
    case "listening":
      return { state: { ...state, status: "live", listening: true } };
    case "speech-start":
      return {
        state: {
          ...flushPartial(state),
          kouSpeaking: false,
          userSpeaking: true,
          activeTool: null,
          error: null,
        },
        stopAudio: true,
      };
    case "speech-end":
      return { state: { ...state, userSpeaking: false } };
    case "speech-discarded":
      return { state: { ...state, userSpeaking: false, error: null } };
    case "interrupted":
      return {
        state: { ...flushPartial(state), kouSpeaking: false, activeTool: null },
        stopAudio: true,
      };
    case "transcript": {
      const text = event.text.trim();
      return {
        state: {
          ...state,
          turns: text
            ? [...state.turns, { id: `user-${state.turns.length}`, role: "user", text, at: event.at || lastAt(state) }]
            : state.turns,
          partialText: "",
          partialId: null,
          kouSpeaking: false,
          userSpeaking: false,
          activeTool: null,
        },
      };
    }
    case "message-start": {
      const next = state.partialText.trim() ? flushPartial(state) : state;
      return { state: { ...next, partialId: event.id || null, partialAt: event.at, partialText: "" } };
    }
    case "text": {
      if (!event.delta) return { state };
      const next =
        state.partialId && event.id && state.partialId !== event.id
          ? flushPartial(state)
          : state;
      return {
        state: {
          ...next,
          partialId: event.id || next.partialId,
          partialText: next.partialText + event.delta,
          kouSpeaking: true,
          activeTool: null,
        },
      };
    }
    case "message": {
      if (event.id && state.seenIds.includes(event.id)) {
        return {
          state:
            state.partialId === event.id
              ? { ...state, partialText: "", partialId: null }
              : state,
        };
      }
      let next =
        state.partialText.trim() && state.partialId !== event.id
          ? flushPartial(state)
          : state;
      if (event.text.trim()) {
        next = {
          ...next,
          turns: [
            ...next.turns,
            {
              id: event.id || `assistant-${next.turns.length}`,
              role: "assistant",
              text: event.text,
              at: event.at || lastAt(next),
            },
          ],
        };
      }
      const seenIds =
        event.id && !next.seenIds.includes(event.id)
          ? [...next.seenIds, event.id]
          : next.seenIds;
      const clearPartial =
        !next.partialId || next.partialId === event.id || !next.partialText.trim();
      return {
        state: {
          ...next,
          seenIds,
          partialText: clearPartial ? "" : next.partialText,
          partialId: clearPartial ? null : next.partialId,
        },
      };
    }
    case "tool": {
      const text = toolLine(event.tool, event.detail);
      if (!text) return { state };
      return {
        state: {
          ...state,
          activeTool: event.tool || event.detail,
          turns: [...state.turns, { id: `tool-${state.turns.length}`, role: "tool", text, at: event.at || lastAt(state) }],
        },
      };
    }
    case "audio":
      return { state: { ...state, kouSpeaking: true }, audio: event.data };
    case "done": {
      let next = state;
      for (const message of event.messages) {
        if (!message.text.trim()) continue;
        if (message.id && next.seenIds.includes(message.id)) continue;
        if (message.id && next.partialId === message.id) {
          next = { ...next, partialText: "", partialId: null };
        }
        next = {
          ...next,
          turns: [
            ...next.turns,
            {
              id: message.id || `assistant-${next.turns.length}`,
              role: "assistant",
              text: message.text,
              at: event.at || lastAt(next),
            },
          ],
          seenIds:
            message.id && !next.seenIds.includes(message.id)
              ? [...next.seenIds, message.id]
              : next.seenIds,
        };
      }
      next = flushPartial(next);
      return {
        state: {
          ...next,
          kouSpeaking: false,
          listening: true,
          userSpeaking: false,
          activeTool: null,
        },
      };
    }
    case "error":
      return { state: { ...state, error: currentTranslate(ERROR_KEYS[event.message.trim()] ?? "call.turnFailed") } };
    default:
      return { state };
  }
}
