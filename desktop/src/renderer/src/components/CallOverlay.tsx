import { useEffect, useRef, useState } from "react";
import type { CallInvitation } from "../api/models";
import { useI18n } from "../i18n";
import { formatCallElapsed } from "../lib/call";
import { useAppStore } from "../store/app";
import { useCallStore } from "../store/call";
import { chatKey, splitChatKey, useChatStore } from "../store/chat";
import { useSessionsStore } from "../store/sessions";
import { useTicker } from "./calloverlay/hooks";
import { IncomingCall } from "./calloverlay/IncomingCall";
import { LiveCall } from "./calloverlay/LiveCall";
import { Icon } from "./Icon";

function ReturnToCall({ title }: { title: string }) {
  const { t } = useI18n();
  const startedAt = useCallStore((state) => state.startedAt);
  const setMinimized = useCallStore((state) => state.setMinimized);
  const button = useRef<HTMLButtonElement>(null);
  const now = useTicker(true, 500);
  useEffect(() => button.current?.focus(), []);
  return (
    <button ref={button} type="button" className="return-call btn btn-primary" onClick={() => setMinimized(false)}>
      <Icon name="phone" size={16} /><span>{t("call.return")} · {title}</span> {formatCallElapsed(startedAt, now)}
    </button>
  );
}

export function CallOverlay() {
  const { t } = useI18n();
  const status = useCallStore((state) => state.status);
  const instanceId = useCallStore((state) => state.instanceId);
  const sessionId = useCallStore((state) => state.sessionId);
  const startedAt = useCallStore((state) => state.startedAt);
  const minimized = useCallStore((state) => state.minimized);
  const setMinimized = useCallStore((state) => state.setMinimized);
  const declineIncoming = useCallStore((state) => state.declineIncoming);
  const chats = useChatStore((state) => state.chats);
  const [ended, setEnded] = useState("");

  let incoming: { instanceId: string; sessionId: string; invitation: CallInvitation } | null = null;
  for (const [key, chat] of Object.entries(chats)) {
    if (chat.incomingCall) {
      incoming = { ...splitChatKey(key), invitation: chat.incomingCall };
      break;
    }
  }
  const active = status === "connecting" || status === "live" || status === "failed";
  const now = useTicker(Boolean(incoming), 500);
  const incomingInstanceId = incoming?.instanceId ?? null;
  const incomingSessionId = incoming?.sessionId || undefined;
  const incomingExpired = incoming ? incoming.invitation.expiresAt <= now : false;

  const target = active ? instanceId : incomingInstanceId;
  const session = active ? sessionId : incomingSessionId;
  const sessionKey = target && session ? chatKey(target, session) : "";
  const profile =
    useAppStore((state) => state.instances.find((item) => item.id === target)?.name) ||
    t("call.kou");
  const sessionName = useSessionsStore((state) =>
    target ? state.byInstance[target]?.list.find((item) => item.id === session)?.name : undefined,
  );
  const title = sessionName || profile;

  useEffect(() => {
    if (!active || status === "failed") setMinimized(false);
  }, [active, status, setMinimized]);

  useEffect(() => {
    if (!active || minimized) return;
    const content = document.querySelector<HTMLElement>(".app-content");
    if (content) content.inert = true;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && status !== "failed" && event.target instanceof Element && !event.target.closest("select, dialog")) {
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
    if (status === "connecting") setEnded("");
  }, [status, startedAt]);

  useEffect(() => {
    if (!ended) return;
    const timeout = setTimeout(() => setEnded(""), 2400);
    return () => clearTimeout(timeout);
  }, [ended]);

  useEffect(() => {
    if (incomingInstanceId && incomingExpired)
      declineIncoming(incomingInstanceId, incomingSessionId);
  }, [incomingInstanceId, incomingSessionId, incomingExpired, declineIncoming]);

  if (active) {
    return minimized && status !== "failed" ? <ReturnToCall title={title} /> : <LiveCall title={title} sessionKey={sessionKey} />;
  }

  if (incoming && !incomingExpired) {
    return (
      <IncomingCall
        call={incoming.invitation}
        title={title}
        sessionKey={sessionKey}
        instanceId={incoming.instanceId}
        sessionId={incomingSessionId}
        now={now}
      />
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
