import { CallAudioPlayer, CallMicrophone, initialCallEventState, reduceCallEvent, type CallDevice, type MicrophoneHandlers } from "../../lib/call";
import type { CallLiveEvent } from "../../api/models";
import type { MessageKey } from "../../i18n/en";
import type { KouApi } from "../../api/client";
import { powerSaveStart, powerSaveStop } from "../../lib/voice";
import { apiFor } from "../../session/manager";
import { chatKey, useChatStore } from "../chat";
import { useCallStore } from "./store";
import { initialCallState, type CallState } from "./types";

let generation = 0;
let deviceToken = 0;
let socket: WebSocket | null = null;
let mic: CallMicrophone | null = null;
let player: CallAudioPlayer | null = null;
let powerSaveId: number | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let listenTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function clearCallTimers(): void {
  if (connectTimer !== null) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
  if (listenTimer !== null) {
    clearTimeout(listenTimer);
    listenTimer = null;
  }
}

function teardown(): void {
  deviceToken += 1;
  clearCallTimers();
  const ws = socket;
  socket = null;
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }
  mic?.stop();
  mic = null;
  player?.stop();
  player = null;
  if (powerSaveId !== null) {
    powerSaveStop(powerSaveId);
    powerSaveId = null;
  }
}

export function incomingKey(instanceId: string, sessionId?: string): string {
  return sessionId ? chatKey(instanceId, sessionId) : instanceId;
}

export function clearIncoming(instanceId: string, sessionId?: string): void {
  const key = incomingKey(instanceId, sessionId);
  const chat = useChatStore.getState().chats[key];
  if (!chat?.incomingCall) return;
  useChatStore.getState().updateChat(key, (current) => ({ ...current, incomingCall: null }));
}

async function failConnecting(gen: number, api: KouApi): Promise<void> {
  try {
    const status = await api.callStatus();
    if (gen !== generation) return;
    failCall(gen, status.busy || status.ringing ? "call.busy" : "call.failed");
  } catch {
    if (gen === generation) failCall(gen, "call.failed");
  }
}

function failCall(gen: number, errorKey: MessageKey): void {
  if (gen !== generation) return;
  generation += 1;
  teardown();
  useCallStore.setState({
    status: "failed",
    kouSpeaking: false,
    listening: false,
    userSpeaking: false,
    activeTool: null,
    micLevel: 0,
    muted: false,
    errorKey,
  });
}

function finishCall(gen: number): void {
  if (gen !== generation) return;
  generation += 1;
  teardown();
  clearIdleTimer();
  useCallStore.setState({
    status: "ended",
    kouSpeaking: false,
    listening: false,
    userSpeaking: false,
    activeTool: null,
    micLevel: 0,
    muted: false,
    errorKey: null,
    error: null,
  });
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (useCallStore.getState().status === "ended") useCallStore.setState({ ...initialCallState() });
  }, 300);
}

function micHandlers(gen: number, ws: WebSocket): MicrophoneHandlers {
  return {
    onFrame: (bytes) => {
      if (gen !== generation) return;
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
    },
    onLevel: (level) => {
      if (gen !== generation) return;
      const rounded = Math.round(level * 100) / 100;
      if (useCallStore.getState().micLevel !== rounded) {
        useCallStore.setState({ micLevel: rounded });
      }
    },
  };
}

function handleLiveEvent(gen: number, event: CallLiveEvent): void {
  if (gen !== generation) return;
  const current = useCallStore.getState();
  const result = reduceCallEvent(
    {
      status: current.status,
      turns: current.turns,
      partialText: current.partialText,
      partialId: current.partialId,
      seenIds: current.seenIds,
      kouSpeaking: current.kouSpeaking,
      listening: current.listening,
      userSpeaking: current.userSpeaking,
      activeTool: current.activeTool,
      error: current.error,
      voiceReady: current.voiceReady,
    },
    event,
  );
  if (event.type === "speech-pending") player?.hold();
  if (event.type === "speech-discarded") player?.resume();
  if (result.stopAudio) player?.stop();
  const patch: Partial<CallState> = { ...result.state };
  if (event.type === "ready") {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  }
  if (event.type === "listening") {
    if (listenTimer !== null) {
      clearTimeout(listenTimer);
      listenTimer = null;
    }
    if (current.errorKey === "call.listenFailed") patch.errorKey = null;
  }
  if (event.type === "audio") patch.kouSpeaking = true;
  if (event.type === "done") patch.kouSpeaking = player?.isPlaying ?? false;
  useCallStore.setState(patch);
  if (event.type === "audio" && event.data) {
    player?.enqueue(event.data, event.format || "wav");
  }
}

async function refreshDevices(gen: number): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) return;
  if (typeof navigator.mediaDevices.enumerateDevices !== "function") return;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    if (gen !== generation) return;
    const seen = new Set<string>();
    const devices: CallDevice[] = [];
    for (const device of all) {
      if (device.kind !== "audioinput" || !device.deviceId) continue;
      const id = device.deviceId === "default" ? "" : device.deviceId;
      if (seen.has(id)) continue;
      seen.add(id);
      devices.push({ id, label: device.label });
    }
    useCallStore.setState({ devices });
  } catch {
    // The selector stays hidden when enumeration is unavailable.
  }
}

export async function beginCall(
  instanceId: string,
  sessionId: string | undefined,
  direction: "outgoing" | "incoming",
  invitationId?: string,
): Promise<void> {
  const gen = ++generation;
  clearIdleTimer();
  teardown();
  useCallStore.setState({
    ...initialCallEventState(),
    status: "connecting",
    instanceId,
    sessionId: sessionId ?? null,
    callId: invitationId ?? null,
    direction,
    muted: false,
    errorKey: null,
    startedAt: Date.now(),
    micLevel: 0,
    devices: [],
    deviceId: null,
  });
  void powerSaveStart().then((id) => {
    if (id === null) return;
    if (gen !== generation) {
      powerSaveStop(id);
      return;
    }
    powerSaveId = id;
  });
  let api: KouApi;
  try {
    api = await apiFor(instanceId);
  } catch {
    if (gen === generation) failCall(gen, "call.failed");
    return;
  }
  if (gen !== generation) return;
  try {
    const status = await api.callStatus();
    if (gen !== generation) return;
    if (status.busy || (direction === "outgoing" && status.ringing)) {
      failCall(gen, "call.busy");
      return;
    }
    if (direction === "outgoing" && !status.available) {
      failCall(gen, "call.failed");
      return;
    }
  } catch {
    if (gen === generation) failCall(gen, "call.failed");
    return;
  }
  let ws: WebSocket;
  try {
    const ticket = await api.issueTicket("call-live");
    if (gen !== generation) return;
    ws = new WebSocket(api.callLiveUrl(invitationId, sessionId, ticket));
  } catch {
    failCall(gen, "call.failed");
    return;
  }
  ws.binaryType = "arraybuffer";
  socket = ws;
  connectTimer = setTimeout(() => {
    connectTimer = null;
    if (gen === generation && useCallStore.getState().status === "connecting") failCall(gen, "call.failed");
  }, 10_000);
  ws.onopen = () => {
    if (gen !== generation) return;
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    listenTimer = setTimeout(() => {
      listenTimer = null;
      if (gen !== generation) return;
      const current = useCallStore.getState();
      if ((current.status === "connecting" || current.status === "live") && !current.listening) {
        useCallStore.setState({ errorKey: "call.listenFailed" });
      }
    }, 40_000);
  };
  const audioPlayer = new CallAudioPlayer();
  audioPlayer.onPlayingChange = (playing) => {
    if (gen !== generation) return;
    useCallStore.setState({ kouSpeaking: playing });
  };
  audioPlayer.onError = () => {
    if (gen !== generation) return;
    useCallStore.setState({ errorKey: "call.audioFailed" });
  };
  player = audioPlayer;
  ws.onmessage = (message) => {
    if (gen !== generation) return;
    if (typeof message.data !== "string") return;
    let raw: unknown;
    try {
      raw = JSON.parse(message.data);
    } catch {
      return;
    }
    handleLiveEvent(gen, api.parseLiveEvent(raw));
  };
  ws.onclose = (event) => {
    if (gen !== generation) return;
    if (socket === ws) socket = null;
    if (useCallStore.getState().status === "connecting") {
      void failConnecting(gen, api);
      return;
    }
    if (event.code === 1000) {
      finishCall(gen);
      return;
    }
    failCall(gen, "call.failed");
  };
  const micInstance = new CallMicrophone();
  micInstance.setMuted(useCallStore.getState().muted);
  mic = micInstance;
  try {
    await micInstance.start(useCallStore.getState().deviceId, micHandlers(gen, ws));
  } catch {
    if (gen === generation) failCall(gen, "call.micDenied");
    return;
  }
  if (gen !== generation) {
    micInstance.stop();
    return;
  }
  void refreshDevices(gen);
}

export function endCallAction(): void {
  const state = useCallStore.getState();
  if (state.status === "idle") return;
  if (state.status === "failed" || state.status === "ended") {
    clearIdleTimer();
    generation += 1;
    teardown();
    useCallStore.setState({ ...initialCallState() });
    return;
  }
  finishCall(generation);
}

export function toggleMuteAction(): void {
  const state = useCallStore.getState();
  if (state.status !== "connecting" && state.status !== "live") return;
  const muted = !state.muted;
  mic?.setMuted(muted);
  useCallStore.setState({ muted, micLevel: muted ? 0 : state.micLevel });
}

export function setDeviceAction(deviceId: string | null): void {
  const state = useCallStore.getState();
  if (state.deviceId === deviceId) return;
  const gen = generation;
  const previous = state.deviceId;
  const ws = socket;
  const oldMic = mic;
  if (!ws || !oldMic || (state.status !== "connecting" && state.status !== "live")) {
    useCallStore.setState({ deviceId });
    return;
  }
  const token = ++deviceToken;
  const next = new CallMicrophone();
  next.setMuted(state.muted);
  useCallStore.setState({ deviceId, errorKey: null });
  void next
    .start(deviceId, micHandlers(gen, ws))
    .then(() => {
      if (gen !== generation || token !== deviceToken) {
        next.stop();
        return;
      }
      oldMic.stop();
      next.setMuted(useCallStore.getState().muted);
      mic = next;
    })
    .catch(() => {
      if (gen !== generation || token !== deviceToken) return;
      useCallStore.setState({ deviceId: previous, errorKey: "call.micDenied" });
    });
}
