import { randomUUID } from "node:crypto";
import { VoiceChannel } from "../gateway/call/channel-state.js";
import { CALL_NOTE_NAME, CALL_STARTED } from "../gateway/call/call-mode.js";
import { cleanSpokenText } from "../llm/messages.js";
import { log } from "../logger.js";
import type { PushChannel } from "../gateway/index.js";
import type { Gateway } from "../gateway/index.js";
import { configureApprovalRecovery } from "../gateway/push/recovery.js";
import { SessionError, defaultSessionId, resolveSessionId } from "../session/index.js";
import type { Session } from "../session/index.js";
import { residentPhonon } from "../voice/phonon-resident.js";
import { synthesizeVoiceBytes } from "../voice/speak.js";
import type { AppBase } from "./app-bootstrap.js";
import type { VoiceSubsystem } from "./app-voice.js";
import type { Tools } from "./app-tools.js";

interface PushRuntimeDeps {
  base: AppBase;
  voice: VoiceSubsystem;
  tools: Tools;
  gateway: Gateway;
  session: Session;
  systemChannel: string;
  pushChannel: PushChannel | undefined;
}

export function setupPushRuntime({
  base,
  voice: voiceSystem,
  tools,
  gateway,
  session,
  systemChannel,
  pushChannel,
}: PushRuntimeDeps): void {
  const { dataDir, policy } = base;
  if (pushChannel !== undefined) {
    pushChannel.configureBrowserHandoff(tools.browserHandoff);
    configureApprovalRecovery({
      channel: pushChannel,
      gateway,
      policy,
      get tools() {
        return tools.registry.toToolSet();
      },
      recordTurn: (messages, sessionId) => session.recordTurn(messages, sessionId),
    });
    pushChannel.configureCall({
      turn: async (text, run) => {
        const voice = run.channel ?? new VoiceChannel();
        const lines: string[] = [];
        const spoken = voice.receive(
          text,
          run.channel
            ? run
            : {
                ...run,
                signal: new AbortController().signal,
                onMessage: (line) => {
                  const clean = cleanSpokenText(line);
                  lines.push(clean);
                  run.onTextDelta(`${clean}\n`);
                },
              },
        );
        if (!run.channel) run.signal.addEventListener("abort", () => voice.close(), { once: true });
        let callSession = defaultSessionId(dataDir);
        const wantedCallSession = run.chatSessionId ?? run.sessionId;
        if (wantedCallSession !== undefined) {
          try {
            callSession = resolveSessionId(dataDir, wantedCallSession);
          } catch (err) {
            if (!(err instanceof SessionError)) throw err;
          }
        }
        void gateway
          .incoming({
            id: run.sessionId ?? `call-${randomUUID()}`,
            user: "owner",
            channel: systemChannel,
            name: run.note ? CALL_NOTE_NAME : "voice",
            preface: { name: CALL_NOTE_NAME, content: CALL_STARTED },
            text,
            sessionId: callSession,
            voice,
          })
          .catch((err) => log.warn(`[call] turn failed: ${String(err)}`))
          .finally(() => voice.close());
        if (run.channel) return spoken;
        await spoken;
        voice.close();
        return lines.join("\n");
      },
      speak: async (text) => (await synthesizeVoiceBytes(text, voiceSystem.voiceSettings(), dataDir, { phonon: residentPhonon.run })).audio,
      language: () => voiceSystem.voiceSettings().language,
      warm: async () => {
        void voiceSystem.warmLocalStt().catch((err: unknown) =>
          log.warn(
            `[call] local STT warm failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        const settings = voiceSystem.voiceSettings();
        if ((settings.provider || "phonon") === "phonon") {
          await residentPhonon.warm(dataDir, settings);
        }
      },
      hold: () => {
        const releaseStt = voiceSystem.holdLocalStt();
        const releaseVoice = residentPhonon.hold();
        return () => {
          releaseVoice();
          releaseStt();
        };
      },
    });
  }
  log.info(`[gateway] channels=${gateway.channelNames().join(", ")}`);
}
