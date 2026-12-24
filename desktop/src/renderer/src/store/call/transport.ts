import { CallAudioPlayer, CallMicrophone, initialCallEventState, reduceCallEvent, type MicrophoneHandlers } from "../../lib/call";
import type { CallLiveEvent } from "../../api/models";
import type { MessageKey } from "../../i18n/en";
import type { KouApi } from "../../api/client";
import { powerSaveStart, powerSaveStop } from "../../lib/voice";
import { apiFor } from "../../session/manager";
import { listMicrophones } from "./devices";
import { returnToCall } from "./reconnect";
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
let silenceTimer: ReturnType<typeof setInterval> | null = null;
let lastEventAt = 0;
/** Set once the server says it lets this call come back. */
let resumableId: string | null = null;

/** The server sends something every 3 seconds, so this long without news is a dead connection. */
const SILENT_MS = 8_000;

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
  if (silenceTimer !== null) {
    clearInterval(silenceTimer);
    silenceTimer = null;
  }
}

function teardown(): void {
  deviceToken += 1;
  clearCallTimers();
  resumableId = null;
  const ws = socket;
  socket = null;
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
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
    reconnecting: false,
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
    reconnecting: false,
    errorKey: null,
    error: null,
  });
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (useCallStore.getState().status === "ended") useCallStore.setState({ ...initialCallState() });
  }, 300);
}

function micHandlers(gen: number): MicrophoneHandlers {
  return {
    onFrame: (bytes) => {
      if (gen !== generation) return;
      if (socket?.readyState === WebSocket.OPEN) socket.send(bytes);
    },
    onMuted: () => {
      if (gen === generation && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "mute" }));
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
    resumableId = event.callId || null;
    patch.reconnecting = false;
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
  const devices = await listMicrophones();
  if (devices && gen === generation) useCallStore.setState({ devices });
}

/** Listens to one connection of the call, the first or a later one. */
function follow(gen: number, api: KouApi, ws: WebSocket): void {
  socket = ws;
  lastEventAt = Date.now();
  ws.onmessage = (message) => {
    if (gen !== generation || ws !== socket || typeof message.data !== "string") return;
    lastEventAt = Date.now();
    let raw: unknown;
    try {
      raw = JSON.parse(message.data);
    } catch {
      return;
    }
    handleLiveEvent(gen, api.parseLiveEvent(raw));
  };
  ws.onclose = (event) => {
    if (gen !== generation || ws !== socket) return;
    socket = null;
    if (useCallStore.getState().status === "connecting") void failConnecting(gen, api);
    else if (event.code === 1000) finishCall(gen);
    else void reconnect(gen, api);
  };
}

async function reconnect(gen: number, api: KouApi): Promise<void> {
  const callId = resumableId;
  if (callId === null) {
    failCall(gen, "call.failed");
    return;
  }
  const lost = socket;
  socket = null;
  lost?.close();
  player?.stop();
  useCallStore.setState({ reconnecting: true, kouSpeaking: false, userSpeaking: false });
  const ws = await returnToCall(api, callId, () => gen === generation);
  if (gen !== generation) {
    ws?.close();
    return;
  }
  if (ws) follow(gen, api, ws);
  else failCall(gen, "call.lost");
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
    reconnecting: false,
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
    ws = new WebSocket(api.callLiveUrl({ id: invitationId, sessionId, ticket }));
  } catch {
    failCall(gen, "call.failed");
    return;
  }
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
  follow(gen, api, ws);
  silenceTimer = setInterval(() => {
    if (resumableId !== null && socket && Date.now() - lastEventAt > SILENT_MS) void reconnect(gen, api);
  }, 1_000);
  const micInstance = new CallMicrophone();
  micInstance.setMuted(useCallStore.getState().muted);
  mic = micInstance;
  try {
    await micInstance.start(useCallStore.getState().deviceId, micHandlers(gen));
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
  const oldMic = mic;
  if (!oldMic || (state.status !== "connecting" && state.status !== "live")) {
    useCallStore.setState({ deviceId });
    return;
  }
  const token = ++deviceToken;
  const next = new CallMicrophone();
  next.setMuted(state.muted);
  useCallStore.setState({ deviceId, errorKey: null });
  void next
    .start(deviceId, micHandlers(gen))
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
