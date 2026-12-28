import { describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../src/renderer/src/store/app";
import { parseCallLiveEvent } from "../../src/renderer/src/api/models";
import {
  audioBlobFromBase64,
  CallAudioPlayer,
  CallMicrophone,
  callOriginText,
  formatCallElapsed,
  initialCallEventState,
  reduceCallEvent,
} from "../../src/renderer/src/lib/call";
import { useCallStore } from "../../src/renderer/src/store/call";
import { useChatStore } from "../../src/renderer/src/store/chat";

function event(raw: Record<string, unknown>) {
  return parseCallLiveEvent({ at: 1, ...raw });
}

describe("call live events", () => {
  it("keeps tools in the transcript without swallowing a final streamed message", () => {
    useAppStore.setState((state) => ({ prefs: { ...state.prefs, language: "en" } }));
    let state = reduceCallEvent(
      initialCallEventState(),
      event({ type: "text", id: "m", delta: "Checking" }),
    ).state;
    state = reduceCallEvent(state, event({ type: "tool", tool: "calendar", detail: "Today" })).state;
    state = reduceCallEvent(state, event({ type: "tool", tool: "widget", detail: "show" })).state;
    state = reduceCallEvent(
      state,
      event({ type: "message", id: "m", text: "Checking your meetings" }),
    ).state;
    expect(state.turns.map((turn) => [turn.role, turn.text])).toEqual([
      ["tool", "Calendar · Today"],
      ["tool", "Widget · Show"],
      ["assistant", "Checking your meetings"],
    ]);
  });

  it("builds the transcript from user speech and streamed messages without duplicates", () => {
    let result = reduceCallEvent(
      { ...initialCallEventState(), status: "connecting" },
      event({ type: "ready" }),
    );
    result = reduceCallEvent(result.state, event({ type: "speech-start" }));
    expect(result.stopAudio).toBe(true);
    result = reduceCallEvent(result.state, event({ type: "transcript", text: "Hola Kou" }));
    expect(result.state.turns).toEqual([{ id: "user-0", role: "user", text: "Hola Kou", at: 1 }]);
    result = reduceCallEvent(result.state, event({ type: "message-start", id: "1:1" }));
    result = reduceCallEvent(result.state, event({ type: "text", id: "1:1", delta: "Hola" }));
    expect(result.state.partialText).toBe("Hola");
    result = reduceCallEvent(
      result.state,
      event({ type: "message", id: "1:1", text: "Hola, ¿cómo estás?" }),
    );
    result = reduceCallEvent(
      result.state,
      event({
        type: "done",
        text: "Hola, ¿cómo estás?",
        messages: [{ id: "1:1", text: "Hola, ¿cómo estás?" }],
      }),
    );
    expect(result.state.turns).toHaveLength(2);
    expect(result.state.listening).toBe(true);
  });

  it("stops playback and keeps the spoken text when interrupted", () => {
    const result = reduceCallEvent(
      {
        ...initialCallEventState(),
        status: "live",
        partialId: "2:1",
        partialText: "Estoy diciendo",
        partialAt: 7,
        kouSpeaking: true,
      },
      event({ type: "interrupted" }),
    );
    expect(result.stopAudio).toBe(true);
    expect(result.state.kouSpeaking).toBe(false);
    expect(result.state.turns).toEqual([{ id: "2:1", role: "assistant", text: "Estoy diciendo", at: 7 }]);
  });

  it("surfaces audio chunks and server errors", () => {
    const audio = reduceCallEvent(
      { ...initialCallEventState(), status: "live" },
      event({ type: "audio", format: "wav", data: "AAAA" }),
    );
    expect(audio.audio).toBe("AAAA");
    expect(audio.state.kouSpeaking).toBe(true);
    const failed = reduceCallEvent(audio.state, event({ type: "error", message: "speech was not understood" }));
    expect(failed.state.error).toMatch(/didn't catch|No te entendí/);
    expect(reduceCallEvent(failed.state, event({ type: "speech-discarded" })).state.error).toBeNull();
  });
});

describe("call helpers and store", () => {
  it("decodes assistant audio, formats elapsed time and origins", async () => {
    const blob = audioBlobFromBase64("AQID", "wav");
    expect(blob.type).toBe("audio/wav");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(formatCallElapsed(1000, 1000 + 65_400)).toBe("01:05");
    expect(formatCallElapsed(1000, 0)).toBe("00:00");
    const labels = { routine: "Routine", notification: "Notification", kou: "Kou" };
    expect(callOriginText("routine", "Morning", labels)).toBe("Routine · Morning");
    expect(callOriginText("notification", "", labels)).toBe("Notification");
    expect(callOriginText("agent", "Kou", labels)).toBe("Kou");
  });

  it("clears the chat invitation when declined or expired", () => {
    const instanceId = "inst-call";
    useChatStore.setState({ chats: {} });
    useChatStore.getState().updateChat(instanceId, (chat) => ({
      ...chat,
      incomingCall: {
        id: "call-1",
        reason: "Routine",
        expiresAt: Date.now() + 10_000,
        origin: "",
        originKind: "routine",
        originTitle: "Morning",
      },
    }));
    useCallStore.getState().declineIncoming(instanceId);
    expect(useChatStore.getState().chats[instanceId]?.incomingCall).toBeNull();

    useChatStore.getState().updateChat(instanceId, (chat) => ({
      ...chat,
      incomingCall: {
        id: "call-2",
        reason: "Expired",
        expiresAt: Date.now() - 1,
        origin: "",
        originKind: "agent",
        originTitle: "Kou",
      },
    }));
    useCallStore.getState().acceptIncoming(instanceId);
    expect(useChatStore.getState().chats[instanceId]?.incomingCall).toBeNull();
    expect(useCallStore.getState().status).toBe("idle");
  });
});

it("resumes the same audio after noise and drops held audio on confirmed speech", async () => {
  const play = vi.fn(async () => {});
  const pause = vi.fn();
  class TestAudio {
    play = play;
    pause = pause;
    removeAttribute() {}
    load() {}
  }
  vi.stubGlobal("Audio", TestAudio);
  const player = new CallAudioPlayer();
  try {
    player.enqueue("YQ==");
    player.hold();
    expect(pause).toHaveBeenCalledOnce();
    player.enqueue("Yg==");
    expect(play).toHaveBeenCalledOnce();
    player.resume();
    expect(play).toHaveBeenCalledTimes(2);
    expect(play.mock.contexts[0]).toBe(play.mock.contexts[1]);
    player.hold();
    player.stop();
    player.resume();
    await Promise.resolve();
    expect(play).toHaveBeenCalledTimes(2);
    expect(player.isPlaying).toBe(false);
    player.hold();
    player.enqueue("Yw==");
    expect(play).toHaveBeenCalledTimes(2);
    player.resume();
    expect(play).toHaveBeenCalledTimes(3);
  } finally {
    player.stop();
    vi.unstubAllGlobals();
  }
});

it("sends the end of the last word before saying the microphone is muted", async () => {
  const processor = { connect() {}, disconnect() {}, onaudioprocess: null as ((event: unknown) => void) | null };
  const node = { connect() {}, disconnect() {}, gain: { value: 1 } };
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16_000;
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => node;
    createScriptProcessor = () => processor;
    createGain = () => node;
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  const sent: string[] = [];
  const mic = new CallMicrophone();
  const capture = () => processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4).fill(0.5) } });
  try {
    await mic.start(null, {
      onFrame: (bytes) => sent.push(bytes.some((byte) => byte !== 0) ? "voice" : "silence"),
      onLevel: () => undefined,
      onMuted: () => sent.push("muted"),
    });
    capture();
    mic.setMuted(true);
    capture();
    capture();
    mic.setMuted(false);
    capture();
    expect(sent).toEqual(["voice", "voice", "muted", "silence", "voice"]);
  } finally {
    mic.stop();
    vi.unstubAllGlobals();
  }
});
