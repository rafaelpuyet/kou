import { type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useCallStore } from "../../store/call";
import { type InstanceChat, useChatStore } from "../../store/chat";
import { ApprovalCard } from "../chat/ApprovalCard";
import { ImageViewer } from "../chat/ImageViewer";
import type { OpenImage } from "../chat/MediaAttachment";
import { Icon } from "../Icon";
import { SentItem } from "./SentItem";

/** What was sent during the call in progress, for its screen. Questions are asked by voice. */
function sentIn(chat: InstanceChat | undefined) {
  const callId = chat?.liveCall;
  if (!chat || !callId) return { items: [], approvals: [] };
  return {
    items: chat.items.filter((item) => item.callId === callId && item.kind !== "call" && item.kind !== "question"),
    approvals: chat.approvals.filter((item) => item.event.callId === callId),
  };
}

/** The conversation of the call in progress, with everything sent during it. */
export function CallTalk({
  sessionKey,
  instanceId,
  sessionId,
  children,
}: {
  sessionKey: string;
  instanceId: string;
  sessionId: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [image, setImage] = useState<OpenImage | null>(null);
  const { items, approvals } = sentIn(useChatStore((state) => state.chats[sessionKey]));
  const turns = useCallStore((state) => state.turns);
  const partialText = useCallStore((state) => state.partialText).trim();
  const partialAt = useCallStore((state) => state.partialAt);
  const activeTool = useCallStore((state) => state.activeTool);
  const [follow, setFollow] = useState(true);
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  // A card grows after it arrives, so the size is followed and not only the count.
  useEffect(() => {
    const box = log.current;
    if (!follow || !box || !content.current) return;
    const toEnd = () => {
      box.scrollTop = box.scrollHeight;
    };
    toEnd();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(toEnd);
    observer.observe(box);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [follow]);

  // What a step changed has a row of its own.
  const told = items.flatMap((item) => (item.kind === "tool" && item.outcome ? [item.detail] : []));
  const spoken = turns.filter((turn) => turn.role !== "tool" || !told.some((detail) => turn.text.endsWith(` · ${detail}`)));
  const lines = partialText
    ? [...spoken, { id: "partial", role: "assistant" as const, text: partialText, at: partialAt || (turns.at(-1)?.at ?? 0) }]
    : spoken;
  const current = lines.filter((line) => line.role !== "tool").at(-1);
  const running = activeTool && lines.at(-1)?.role === "tool" ? lines.at(-1) : undefined;
  const rows: { key: string; at: number; node: ReactNode }[] = [
    ...lines.map((line) => ({
      key: line.id,
      at: line.at,
      node: (
        <p className={`call-line is-${line.role}${line === current ? " is-now" : ""}${line === running ? " is-running" : ""}`}>
          {line.role !== "tool" && <span className="sr-only">{t(line.role === "user" ? "call.you" : "call.kou")}: </span>}
          {line.text}
        </p>
      ),
    })),
    ...items.map((item) => ({
      key: item.key,
      at: item.at,
      node: <SentItem item={item} instanceId={instanceId} sessionId={sessionId} onOpenImage={setImage} />,
    })),
    ...approvals.map((approval) => ({
      key: approval.key,
      at: approval.event.at,
      node: <ApprovalCard approval={approval} activeId={instanceId} sessionId={sessionId} />,
    })),
  ].sort((a, b) => a.at - b.at);

  return (
    <div className="call-talk">
      <div
        className="call-log"
        ref={log}
        role="log"
        aria-label={t("chat.transcription")}
        onScroll={(event) => {
          const box = event.currentTarget;
          setFollow(box.scrollHeight - box.scrollTop - box.clientHeight < 32);
        }}
      >
        <div className="call-lines" ref={content}>
          {rows.map((row) => (
            <div key={row.key} className="call-row">{row.node}</div>
          ))}
          {children}
        </div>
      </div>
      {!follow && (
        <button type="button" className="btn btn-soft btn-sm call-to-live" onClick={() => setFollow(true)}>
          <Icon name="arrowDown" size={14} />
          {t("call.live")}
        </button>
      )}
      {image && <ImageViewer image={image} onClose={() => setImage(null)} />}
    </div>
  );
}
