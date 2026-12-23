import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { CallLiveClientEvent, CallLiveServerEvent } from "@kou/protocol";
import { log } from "../../logger.js";
import { dropWhenSilent } from "../live-socket.js";
import { SAMPLE_RATE, VAD_FRAME_SAMPLES } from "./live-audio.js";
import { LiveCall } from "./live-session.js";
import type { LiveCallIdentity, LiveCallOptions } from "./live-types.js";
import { acceptCallUpgrades } from "./live-upgrade.js";

const VOICE_LIMIT_MS = 60_000;
/** The first sentence may have to wait for the voice to download. */
const FIRST_VOICE_LIMIT_MS = 180_000;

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
  const writes = new Set<Promise<void>>();
  const wss = new WebSocketServer({ noServer: true });

  acceptCallUpgrades(server, wss, opts);

  wss.on("connection", (ws: WebSocket, identity: LiveCallIdentity) => {
    dropWhenSilent(ws);
    const releaseVoiceModels = opts.holdVoiceModels?.();
    const send = (event: CallLiveServerEvent): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    };
    voiceReady = opts.warmVoice === undefined;
    send({ type: "ready", listening: false, voiceReady, sampleRate: SAMPLE_RATE, frameMs: (VAD_FRAME_SAMPLES / SAMPLE_RATE) * 1000 });
    log.info("[call] live client connected");
    void warmVoice().then(() => {
      send({ type: "voice-ready" });
      log.info("[call] voice warm");
    }, (err: unknown) => log.warn(`[call] voice warm failed: ${err instanceof Error ? err.message : String(err)}`));

    const call = new LiveCall(identity, opts, send, () => voiceReady ? VOICE_LIMIT_MS : FIRST_VOICE_LIMIT_MS);

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        call.audio(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
        return;
      }
      try {
        call.receive(JSON.parse(data.toString()) as Partial<CallLiveClientEvent>);
      } catch {
        // text that is not JSON does not interrupt the call
      }
    });
    ws.on("error", (err) => log.warn(`[call] socket failed: ${err.message}`));
    ws.on("close", () => {
      const saved = call.end()
        .catch((error: unknown) => log.error("[call] failed to persist call", error))
        .finally(() => {
          releaseVoiceModels?.();
          writes.delete(saved);
        });
      writes.add(saved);
      opts.onHangUp?.(identity.id);
    });
  });

  return Object.assign(wss, {
    async drain() {
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await Promise.all(writes);
    },
  });
}
