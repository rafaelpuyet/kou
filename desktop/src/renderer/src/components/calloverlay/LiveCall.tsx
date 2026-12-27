import { useEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { formatCallElapsed } from "../../lib/call";
import { toolDisplayName } from "../../lib/tools";
import { useCallStore, voiceLevel } from "../../store/call";
import { Icon } from "../Icon";
import { CallControl, CallFrame } from "./CallFrame";
import type { SealMode } from "./CallSeal";
import { CallTalk } from "./CallTalk";
import { useTicker } from "./hooks";

const micLevel = () => useCallStore.getState().micLevel;

function MicrophonePicker() {
  const { t } = useI18n();
  const devices = useCallStore((state) => state.devices);
  const deviceId = useCallStore((state) => state.deviceId);
  const setDevice = useCallStore((state) => state.setDevice);
  const options = devices.some((device) => device.id === "") ? devices : [{ id: "", label: "" }, ...devices];
  if (options.length < 2) return null;
  return (
    <select
      className="select call-device"
      aria-label={t("call.microphone")}
      title={t("call.microphone")}
      value={deviceId ?? ""}
      onChange={(event) => setDevice(event.target.value || null)}
    >
      {options.map((device) => (
        <option key={device.id || "default"} value={device.id}>
          {device.label || t("call.mic")}
        </option>
      ))}
    </select>
  );
}

function Elapsed() {
  const startedAt = useCallStore((state) => state.startedAt);
  const now = useTicker(true, 500);
  return <p className="call-time">{formatCallElapsed(startedAt, now)}</p>;
}

/** What the call is doing. Only what the seal and the conversation do not already show is written. */
function useCallState(): { mode: SealMode; text: string; written: boolean } {
  const { t } = useI18n();
  const status = useCallStore((state) => state.status);
  const muted = useCallStore((state) => state.muted);
  const reconnecting = useCallStore((state) => state.reconnecting);
  const errorKey = useCallStore((state) => state.errorKey);
  const kouSpeaking = useCallStore((state) => state.kouSpeaking);
  const listening = useCallStore((state) => state.listening);
  const voiceReady = useCallStore((state) => state.voiceReady);
  const userSpeaking = useCallStore((state) => state.userSpeaking);
  const activeTool = useCallStore((state) => state.activeTool);
  const empty = useCallStore((state) => state.turns.length === 0 && !state.partialText.trim());
  if (status === "failed") return { mode: "lost", text: t(errorKey ?? "call.failed"), written: true };
  if (reconnecting) return { mode: "lost", text: t("call.reconnecting"), written: true };
  const said = (mode: SealMode, text: string, written = false) =>
    errorKey ? { mode, text: t(errorKey), written: true } : { mode, text, written };
  if (userSpeaking && !muted) return said("person", t("call.hearing"));
  if (kouSpeaking) return said("voice", t("call.speaking"));
  if (activeTool) return said("work", t("chat.toolRunning", { tool: toolDisplayName(activeTool, t) }));
  if (status === "connecting" || !listening) {
    return said("ring", t(!voiceReady && status === "live" ? "call.preparingVoice" : "call.connecting"), true);
  }
  return said("quiet", t(muted ? "call.muted" : "call.listening"), empty);
}

export function LiveCall({ title, sessionKey }: { title: string; sessionKey: string }) {
  const { t } = useI18n();
  const status = useCallStore((state) => state.status);
  const instanceId = useCallStore((state) => state.instanceId);
  const sessionId = useCallStore((state) => state.sessionId);
  const muted = useCallStore((state) => state.muted);
  const error = useCallStore((state) => state.error);
  const { endCall, toggleMute, setMinimized, startOutgoing } = useCallStore.getState();
  const { mode, text, written } = useCallState();
  const first = useRef<HTMLButtonElement>(null);
  const microphone = useRef<HTMLButtonElement>(null);
  const failed = status === "failed";

  useEffect(() => first.current?.focus(), [failed]);

  useEffect(
    () =>
      useCallStore.subscribe((state) => {
        const level = state.userSpeaking && !state.muted ? state.micLevel : 0;
        microphone.current?.style.setProperty("--level", String(level));
      }),
    [],
  );

  return (
    <section className="call-page" role="dialog" aria-modal="true" aria-labelledby="call-title">
      <CallFrame
        sessionKey={sessionKey}
        mode={mode}
        level={mode === "voice" ? voiceLevel : micLevel}
        header={
          <>
            {!failed && (
              <button
                ref={first}
                type="button"
                className="icon-btn"
                aria-label={t("call.toChat")}
                title={t("call.toChat")}
                onClick={() => setMinimized(true)}
              >
                <Icon name="arrowLeft" size={20} />
              </button>
            )}
            <div className="call-heading">
              <h2 id="call-title">{title}</h2>
              {!failed && <Elapsed />}
            </div>
            {!failed && <MicrophonePicker />}
          </>
        }
        talk={
          <CallTalk sessionKey={sessionKey} instanceId={instanceId ?? ""} sessionId={sessionId ?? ""}>
            {error && error !== text && <p className="call-error">{error}</p>}
            <p className={written ? "call-state" : "sr-only"} role="status">{text}</p>
          </CallTalk>
        }
        controls={
          failed ? (
            <>
              <button ref={first} type="button" className={`btn ${instanceId ? "btn-ghost" : "btn-primary"}`} onClick={endCall}>
                {t("common.close")}
              </button>
              {instanceId && (
                <button type="button" className="btn btn-primary" onClick={() => startOutgoing(instanceId, sessionId ?? undefined)}>
                  <Icon name="phone" size={18} />
                  {t("call.redial")}
                </button>
              )}
            </>
          ) : (
            <>
              <CallControl
                ref={microphone}
                look="mic"
                icon="mic"
                label={t(muted ? "call.unmute" : "call.mute")}
                pressed={muted}
                onClick={toggleMute}
              />
              <CallControl look="end" icon="phone" label={t("call.end")} onClick={endCall} />
            </>
          )
        }
      />
    </section>
  );
}
