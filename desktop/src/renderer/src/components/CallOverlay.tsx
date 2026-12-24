import { useEffect, useRef, useState } from "react";
import type { CallInvitation } from "../api/models";
import { useI18n } from "../i18n";
import { callOriginText, formatCallElapsed } from "../lib/call";
import { formatCountdown } from "../lib/format";
import { useAppStore } from "../store/app";
import { useCallStore } from "../store/call";
import { chatKey, splitChatKey, useChatStore } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { toolDisplayName } from "../lib/tools";
import { Icon } from "./Icon";
import { useTicker } from "./calloverlay/hooks";
import { Transcript, useSentCount, VoiceMark } from "./calloverlay/widgets";

export function CallOverlay() {
  const { t } = useI18n();
  const status = useCallStore((state) => state.status);
  const instanceId = useCallStore((state) => state.instanceId);
  const startedAt = useCallStore((state) => state.startedAt);
  const muted = useCallStore((state) => state.muted);
  const reconnecting = useCallStore((state) => state.reconnecting);
  const errorKey = useCallStore((state) => state.errorKey);
  const error = useCallStore((state) => state.error);
  const sessionId = useCallStore((state) => state.sessionId);
  const startOutgoing = useCallStore((state) => state.startOutgoing);
  const kouSpeaking = useCallStore((state) => state.kouSpeaking);
  const listening = useCallStore((state) => state.listening);
  const voiceReady = useCallStore((state) => state.voiceReady);
  const userSpeaking = useCallStore((state) => state.userSpeaking);
  const activeTool = useCallStore((state) => state.activeTool);
  const devices = useCallStore((state) => state.devices);
  const deviceId = useCallStore((state) => state.deviceId);
  const endCall = useCallStore((state) => state.endCall);
  const toggleMute = useCallStore((state) => state.toggleMute);
  const setDevice = useCallStore((state) => state.setDevice);
  const acceptIncoming = useCallStore((state) => state.acceptIncoming);
  const declineIncoming = useCallStore((state) => state.declineIncoming);
  const chats = useChatStore((state) => state.chats);

  let incoming: { instanceId: string; sessionId: string; invitation: CallInvitation } | null = null;
  for (const [key, chat] of Object.entries(chats)) {
    if (chat.incomingCall) {
      const parsed = splitChatKey(key);
      incoming = {
        instanceId: parsed.instanceId,
        sessionId: parsed.sessionId,
        invitation: chat.incomingCall,
      };
      break;
    }
  }
  const active = status === "connecting" || status === "live" || status === "failed";
  const now = useTicker(status === "connecting" || status === "live" || Boolean(incoming), 500);
  const incomingInstanceId = incoming?.instanceId ?? null;
  const incomingSessionId = incoming?.sessionId || undefined;
  const incomingCall = incoming?.invitation ?? null;
  const incomingExpired = incomingCall ? incomingCall.expiresAt <= now : false;
  const incomingVisible = Boolean(
    incomingCall && incomingInstanceId && !incomingExpired && !active,
  );

  const answerRef = useRef<HTMLButtonElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const minimized = useCallStore((state) => state.minimized);
  const setMinimized = useCallStore((state) => state.setMinimized);
  const [transcript, setTranscript] = useState(true);
  const [ended, setEnded] = useState("");
  const target = active ? instanceId : incomingInstanceId;
  const session = active ? sessionId : incomingSessionId;
  const sessionKey = target && session ? chatKey(target, session) : "";
  const sent = useSentCount(sessionKey);
  const profile =
    useAppStore((state) => state.instances.find((item) => item.id === target)?.name) ||
    t("call.kou");
  const sessionName = useSessionsStore((state) =>
    target ? state.byInstance[target]?.list.find((item) => item.id === session)?.name : undefined,
  );

  const title = sessionName || profile;

  useEffect(() => {
    if (incomingVisible) dialog.current?.showModal();
    if (!active || status === "failed") setMinimized(false);
  }, [active, incomingVisible, status, setMinimized]);

  useEffect(() => {
    if (!active || minimized) return;
    const content = document.querySelector<HTMLElement>(".app-content");
    if (content) content.inert = true;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && status !== "failed" && event.target instanceof Element && !event.target.closest("select")) {
        setMinimized(true);
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      if (content) content.inert = false;
      window.removeEventListener("keydown", onKey, true);
    };
  }, [active, minimized, status, setMinimized]);

  useEffect(() => {
    if (status === "ended") setEnded(formatCallElapsed(startedAt));
    if (status === "connecting") {
      setEnded("");
      setTranscript(true);
    }
  }, [status, startedAt]);

  // Something sent has to be seen, and may need an answer.
  useEffect(() => {
    if (sent > 0) setTranscript(true);
  }, [sent]);

  useEffect(() => {
    if (!ended) return;
    const timeout = setTimeout(() => setEnded(""), 2400);
    return () => clearTimeout(timeout);
  }, [ended]);

  useEffect(() => {
    if (incomingVisible) answerRef.current?.focus();
  }, [incomingVisible, incomingCall?.id]);

  useEffect(() => {
    if (active) toggleRef.current?.focus();
  }, [active, minimized]);

  useEffect(() => {
    if (status === "failed") closeRef.current?.focus();
  }, [status]);

  useEffect(() => {
    if (incomingInstanceId && incomingExpired)
      declineIncoming(incomingInstanceId, incomingSessionId);
  }, [incomingInstanceId, incomingSessionId, incomingExpired, declineIncoming]);

  if (active && minimized && status !== "failed") {
    return (
      <button ref={toggleRef} type="button" className="return-call btn btn-primary" onClick={() => setMinimized(false)}>
        <Icon name="phone" size={16} /><span>{t("call.return")} · {title}</span> {formatCallElapsed(startedAt, now)}
      </button>
    );
  }

  if (active) {
    const showTranscript = transcript && status !== "failed";
    const statusText =
      status === "failed"
        ? t(errorKey ?? "call.failed")
        : reconnecting
          ? t("call.reconnecting")
        : errorKey
          ? t(errorKey)
          : userSpeaking && !muted
            ? t("call.hearing")
            : kouSpeaking
              ? t("call.speaking")
              : activeTool
                ? t("chat.toolRunning", { tool: toolDisplayName(activeTool, t) })
                : status === "connecting" || !listening
                  ? !voiceReady && status === "live"
                    ? t("call.preparingVoice")
                    : t("call.connecting")
                  : muted
                    ? t("call.muted")
                    : t("call.listening");
    const avatarState =
      status === "failed"
        ? "is-failed"
        : kouSpeaking
          ? "is-speaking"
          : muted
            ? "is-muted"
            : status === "connecting" || reconnecting
              ? "is-connecting"
              : "is-listening";
    const deviceOptions = devices.some((device) => device.id === "")
      ? devices
      : [{ id: "", label: "" }, ...devices];
    const showDevices = deviceOptions.length > 1;
    const muteLabel = muted ? t("call.unmute") : t("call.mute");
    return (
      <section className="call-page" role="dialog" aria-modal="true" aria-labelledby="call-title">
        <div className="call-sheet">
        {status !== "failed" && (
          <header>
            <button ref={toggleRef} type="button" className="btn btn-ghost" onClick={() => setMinimized(true)}>
              <Icon name="arrowLeft" size={17} />{t("call.toChat")}
            </button>
          </header>
        )}
        <div className={`call-panel${showTranscript ? " with-log" : ""}${sent > 0 ? " with-items" : ""}`}>
          <div className="call-stage">
            <div className="call-head">
              <VoiceMark sessionKey={sessionKey} state={avatarState} />
              <h2 id="call-title" className="call-title">
                {title}
              </h2>
              <p className="call-status" role="status">
                {statusText}
              </p>
              {error && error !== statusText && <p className="call-error">{error}</p>}
              <p className="call-timer">
                <Icon name="phone" size={14} />
                {formatCallElapsed(startedAt, now)}
              </p>
            </div>
            {status === "failed" ? (
              <div className="call-controls call-controls-failed">
                <button ref={closeRef} type="button" className="btn btn-primary" onClick={endCall}>
                  {t("common.close")}
                </button>
                {instanceId && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    onClick={() => startOutgoing(instanceId, sessionId ?? undefined)}
                  >
                    <Icon name="phone" size={18} />
                    {t("call.redial")}
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="call-controls">
                  <button
                    type="button"
                    className="call-control"
                    aria-label={muteLabel}
                    aria-pressed={muted}
                    onClick={toggleMute}
                  >
                    <span className="call-control-icon call-mic">
                      <Icon name="mic" size={22} />
                    </span>
                    <span className="call-control-label">{muteLabel}</span>
                  </button>
                  <button
                    type="button"
                    className="call-control"
                    aria-label={t("chat.transcription")}
                    aria-pressed={transcript}
                    onClick={() => setTranscript(!transcript)}
                  >
                    <span className="call-control-icon">
                      <Icon name="chat" size={22} />
                    </span>
                    <span className="call-control-label">{t("chat.transcription")}</span>
                  </button>
                  <button
                    type="button"
                    className="call-control call-control-end"
                    aria-label={t("call.end")}
                    onClick={endCall}
                  >
                    <span className="call-control-icon">
                      <Icon name="phone" size={22} />
                    </span>
                    <span className="call-control-label">{t("call.end")}</span>
                  </button>
                </div>
                {showDevices ? (
                  <label className="call-device">
                    <span className="call-device-label">{t("call.microphone")}</span>
                    <select
                      className="select call-device-select"
                      aria-label={t("call.microphone")}
                      value={deviceId ?? ""}
                      onChange={(event) => setDevice(event.target.value || null)}
                    >
                      {deviceOptions.map((device) => (
                        <option key={device.id || "default"} value={device.id}>
                          {device.label || t("call.mic")}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </>
            )}
          </div>
          {showTranscript && <Transcript sessionKey={sessionKey} instanceId={target ?? ""} sessionId={session ?? ""} />}
        </div>
        </div>
      </section>
    );
  }

  if (incomingCall && incomingInstanceId && !incomingExpired) {
    const origin = callOriginText(incomingCall.originKind, incomingCall.originTitle, {
      routine: t("chat.callOriginRoutine"),
      notification: t("chat.callOriginNotification"),
      kou: t("chat.callOriginKou"),
    });
    return (
      <dialog
        ref={dialog}
        className="call-overlay"
        aria-labelledby="call-incoming-title"
        onCancel={(event) => {
          event.preventDefault();
          declineIncoming(incomingInstanceId, incomingSessionId);
        }}
      >
        <div className="call-incoming">
          <h2 id="call-incoming-title" className="call-status">
            {t("call.incomingTitle")}
          </h2>
          <VoiceMark sessionKey={sessionKey} state="is-ringing" />
          <h3 className="call-title">{title}</h3>
          <p className="call-incoming-origin">{t("call.from", { origin })}</p>
          {incomingCall.reason.trim() ? (
            <p className="call-incoming-reason">{incomingCall.reason}</p>
          ) : null}
          <p className="call-incoming-countdown">
            {t("call.ringing", { time: formatCountdown(incomingCall.expiresAt - now) })}
          </p>
          <div className="dialog-actions call-incoming-actions">
            <button
              type="button"
              className="btn call-decline"
              aria-label={t("call.decline")}
              onClick={() => declineIncoming(incomingInstanceId, incomingSessionId)}
            >
              <Icon name="phone" size={18} />
              {t("call.decline")}
            </button>
            <button
              ref={answerRef}
              type="button"
              className="btn btn-primary call-answer"
              aria-label={t("call.answer")}
              onClick={() => acceptIncoming(incomingInstanceId, incomingSessionId)}
            >
              <Icon name="phone" size={18} />
              {t("call.answer")}
            </button>
          </div>
        </div>
      </dialog>
    );
  }

  return ended ? (
    <div role="status" className="call-ended">
      <Icon name="phone" size={16} />
      {t("call.ended")}
      <span>{ended}</span>
    </div>
  ) : null;
}
