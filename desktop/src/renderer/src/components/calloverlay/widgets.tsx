import { useI18n } from "../../i18n";
import { useCallStore } from "../../store/call";
import { Icon } from "../Icon";
import { SessionEmblem, useEmblem } from "../SessionEmblem";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { useChatStore, type InstanceChat } from "../../store/chat";
import { ApprovalCard } from "../chat/ApprovalCard";
import { ImageViewer } from "../chat/ImageViewer";
import type { OpenImage } from "../chat/MediaAttachment";
import { TimelineItemView } from "../chat/TimelineItemView";

export function VoiceMark({ sessionKey, state }: { sessionKey: string; state: string }) {
  const mark = useEmblem(sessionKey);
  const level = useCallStore((call) => (call.muted ? 0 : call.micLevel));
  return (
    <div
      className={`call-avatar ${state}`}
      aria-hidden="true"
      style={{ "--level": level } as CSSProperties}
    >
      <span className="call-wave" />
      <span className="call-wave" />
      <span className="call-wave" />
      <SessionEmblem mark={mark} size={72} />
    </div>
  );
}

/** What was sent during the call in progress, for its screen. */
function sentIn(chat: InstanceChat | undefined) {
  const callId = chat?.liveCall;
  if (!chat || !callId) return { items: [], approvals: [] };
  return {
    items: chat.items.filter((item) => item.callId === callId && item.kind !== "call"),
    approvals: chat.approvals.filter((item) => item.event.callId === callId),
  };
}

export function useSentCount(sessionKey: string): number {
  return useChatStore((state) => {
    const { items, approvals } = sentIn(state.chats[sessionKey]);
    return items.length + approvals.length;
  });
}

export function Transcript({ sessionKey, instanceId, sessionId }: { sessionKey: string; instanceId: string; sessionId: string }) {
  const { t } = useI18n();
  const [image, setImage] = useState<OpenImage | null>(null);
  const { items, approvals } = sentIn(useChatStore((state) => state.chats[sessionKey]));
  const count = items.length + approvals.length;
  const turns = useCallStore((state) => state.turns);
  const partialText = useCallStore((state) => state.partialText);
  const [follow, setFollow] = useState(true);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (follow && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [turns, partialText, count, follow]);

  const target = { activeId: instanceId, sessionId };
  const rows: { key: string; at: number; node: ReactNode }[] = [
    ...turns.map((turn) => ({
      key: turn.id,
      at: turn.at,
      node: (
        <div className={`call-turn call-turn-${turn.role}`}>
          <span className="call-turn-role">
            {turn.role === "user" ? t("call.you") : turn.role === "tool" ? t("call.tool") : t("call.kou")}
          </span>
          <p className="call-turn-text">{turn.text}</p>
        </div>
      ),
    })),
    ...items.map((item) => ({
      key: item.key,
      at: item.at,
      node: (
        <TimelineItemView
          // The voice says the text of a message: here only its files are missing.
          item={item.kind === "assistant" && item.attachments.length > 0 ? { ...item, text: "" } : item}
          {...target}
          side={item.kind === "assistant" ? "other" : null}
          searchQuery=""
          onOpenImage={setImage}
        />
      ),
    })),
    ...approvals.map((approval) => ({
      key: approval.key,
      at: approval.event.at,
      node: <ApprovalCard approval={approval} {...target} />,
    })),
  ].sort((a, b) => a.at - b.at);

  return (
    <section className="call-history">
      <div className="call-history-head">
        <h3>{t("chat.transcription")}</h3>
        {!follow && (
          <button type="button" className="link-btn" onClick={() => setFollow(true)}>
            <Icon name="arrowDown" size={14} />
            {t("call.live")}
          </button>
        )}
      </div>
      <div
        className="call-transcript"
        ref={log}
        role="log"
        aria-label={t("chat.transcription")}
        onScroll={(event) => {
          const el = event.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
      >
        {!rows.length && !partialText.trim() && (
          <p className="call-placeholder">{t("call.noTurns")}</p>
        )}
        {rows.map((row) => (
          <div key={row.key} className="call-row">{row.node}</div>
        ))}
        {partialText.trim() && (
          <div className="call-turn call-turn-assistant is-partial">
            <span className="call-turn-role">{t("call.kou")}</span>
            <p className="call-turn-text">{partialText}</p>
          </div>
        )}
      </div>
      {image && <ImageViewer image={image} onClose={() => setImage(null)} />}
    </section>
  );
}
