import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { CallLiveClientEvent, CallLiveServerEvent } from "@kou/protocol";
import { log } from "../../logger.js";
import { dropWhenSilent } from "../live-socket.js";
import type { CallEnding } from "./call-mode.js";
import { onScreenPhrase, type OnScreen } from "./on-screen.js";
import { SAMPLE_RATE, VAD_FRAME_SAMPLES } from "./live-audio.js";
import { LiveCall } from "./live-session.js";
import type { LiveCallIdentity, LiveCallOptions } from "./live-types.js";
import { acceptCallUpgrades } from "./live-upgrade.js";

const VOICE_LIMIT_MS = 60_000;
/** The first sentence may have to wait for the voice to download. */
const FIRST_VOICE_LIMIT_MS = 180_000;
/** How long a call waits for the device that lost its connection. */
const RETURN_MS = 30_000;
/** The microphone never stops sending, so a device this quiet has lost its connection. */
const SILENT_MS = 2_000;
const RESUMABLE_PING_MS = 5_000;
/** Lets the app notice a dead connection, which no socket reports by itself. */
const HEARTBEAT_MS = 3_000;

export interface CallClient {
  device: string;
  /** The app comes back to the same call after losing the connection. */
  resumable: boolean;
}

interface OpenCall {
  id: string;
  sessionId?: string;
  device: string;
  resumable: boolean;
  call: LiveCall;
  ws?: WebSocket;
  heardAt: number;
  end: (how: CallEnding) => void;
  /** Settles once the call is saved and its last words are with the agent. */
  over: Promise<void>;
}

/**
 * Open call: the phone sends continuous PCM; the server detects voice, transcribes each
 * utterance and replies in sentences. When the person speaks again, the current reply is
 * replaced by the new one. Echo cancellation depends on the microphone and earpiece.
 */
export function attachLiveCall(server: Server, opts: LiveCallOptions) {
  let voiceReady = opts.warmVoice === undefined;
  let warming: Promise<void> | undefined;
  const warmVoice = (): Promise<void> => {
    warming ??= Promise.resolve()
      .then(() => opts.warmVoice?.())
      .then(() => { voiceReady = true; })
      .finally(() => { warming = undefined; });
    return warming;
  };
  const returnMs = opts.returnMs ?? RETURN_MS;
  const writes = new Set<Promise<void>>();
  const wss = new WebSocketServer({ noServer: true });
  let open: OpenCall | undefined;
  /** The open call and the ones still being saved. */
  const unsettled = new Set<OpenCall>();

  const emit = (ws: WebSocket | undefined, event: CallLiveServerEvent): void => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  };

  /** Connects a device to its call, the first time or after losing the connection. */
  const attach = (current: OpenCall, ws: WebSocket): void => {
    const returning = current.ws !== undefined;
    const previous = current.ws;
    current.ws = ws;
    current.heardAt = Date.now();
    previous?.terminate();
    dropWhenSilent(ws, current.resumable ? RESUMABLE_PING_MS : undefined);
    const heard = (): void => { current.heardAt = Date.now(); };
    ws.on("pong", heard);
    ws.on("message", (data, isBinary) => {
      if (current.ws !== ws) return;
      heard();
      if (isBinary) {
        current.call.audio(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
        return;
      }
      try {
        current.call.receive(JSON.parse(data.toString()) as Partial<CallLiveClientEvent>);
      } catch {
        // text that is not JSON does not interrupt the call
      }
    });
    ws.on("error", (err) => log.warn(`[call] socket failed: ${err.message}`));
    const heartbeat = current.resumable ? setInterval(() => emit(ws, { type: "ping" }), HEARTBEAT_MS) : undefined;
    let returnLimit: ReturnType<typeof setTimeout> | undefined;
    ws.on("close", (code) => {
      clearInterval(heartbeat);
      if (current.ws !== ws) {
        clearTimeout(returnLimit);
        return;
      }
      // 1001: the page itself was closed, so nobody is left to come back.
      if (code === 1000 || code === 1001 || code === 1005) return current.end("hangup");
      if (!current.resumable) return current.end("lost");
      log.info("[call] connection lost; waiting for the device");
      current.call.pause(current.heardAt);
      returnLimit = setTimeout(() => {
        if (current.ws === ws) current.end("lost");
      }, returnMs);
    });
    emit(ws, {
      type: "ready", listening: false, voiceReady, sampleRate: SAMPLE_RATE, frameMs: (VAD_FRAME_SAMPLES / SAMPLE_RATE) * 1000,
      callId: current.id,
      ...(returning ? { turns: [...current.call.turns] } : {}),
    });
    if (returning) {
      log.info("[call] the device is back");
      current.call.resume();
    } else log.info("[call] live client connected");
  };

  const busy = (device?: string): boolean =>
    open !== undefined && (open.device !== device || (open.ws?.readyState === WebSocket.OPEN && Date.now() - open.heardAt < SILENT_MS));

  acceptCallUpgrades(server, wss, opts, {
    busy,
    resume: (id, device) => {
      const current = open;
      return current?.id === id && current.device === device ? (ws) => attach(current, ws) : undefined;
    },
  });

  wss.on("connection", (ws: WebSocket, identity: LiveCallIdentity, client: CallClient) => {
    // Only a stale call of this same device gets here.
    open?.end("lost");
    const releaseVoiceModels = opts.holdVoiceModels?.();
    voiceReady = opts.warmVoice === undefined;
    const send = (event: CallLiveServerEvent): void => emit(current.ws, event);
    const call = new LiveCall(identity, opts, send, () => voiceReady ? VOICE_LIMIT_MS : FIRST_VOICE_LIMIT_MS);
    let settled = (): void => undefined;
    const current: OpenCall = {
      id: identity.id,
      ...(identity.chatSessionId !== undefined ? { sessionId: identity.chatSessionId } : {}),
      ...client,
      call,
      heardAt: Date.now(),
      over: new Promise((resolve) => { settled = resolve; }),
      end: (how) => {
        if (open === current) open = undefined;
        if (how === "lost") call.pause(current.heardAt);
        const saved = call.end(how)
          .catch((error: unknown) => log.error("[call] failed to persist call", error))
          .finally(() => {
            releaseVoiceModels?.();
            writes.delete(saved);
            unsettled.delete(current);
            settled();
          });
        writes.add(saved);
        opts.onHangUp?.(identity.id);
      },
    };
    open = current;
    unsettled.add(current);
    opts.onOpen?.(identity);
    attach(current, ws);
    void warmVoice().then(() => {
      send({ type: "voice-ready" });
      log.info("[call] voice warm");
    }, (err: unknown) => log.warn(`[call] voice warm failed: ${err instanceof Error ? err.message : String(err)}`));
    call.start();
  });

  return Object.assign(wss, {
    /** Whether `device` has to wait to call; without one, whether there is any call. */
    busy,
    callOf: (device?: string): string | undefined => open?.device === device ? open?.id : undefined,
    callIn: (sessionId: string): string | undefined => open?.sessionId === sessionId ? open.id : undefined,
    /** Resolves when the session is not in a call, with whether it had to wait. */
    async released(sessionId: string): Promise<boolean> {
      for (let waited = false; ; waited = true) {
        const call = [...unsettled].find((item) => item.sessionId === sessionId);
        if (call === undefined) return waited;
        await call.over;
      }
    },
    /** Gives the agent an answer the person tapped during the call, as if they had said it. */
    tell: (sessionId: string, text: string): boolean => open?.sessionId === sessionId && open.call.tell(text),
    announce: (sessionId: string, kind: OnScreen): void => {
      if (open?.sessionId === sessionId) open.call.announce(onScreenPhrase(kind, opts.language?.()));
    },
    async drain() {
      open?.end("shutdown");
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await Promise.all(writes);
    },
  });
}
