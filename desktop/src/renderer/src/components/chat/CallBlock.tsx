import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { formatClock, formatDuration } from "../../lib/format";
import type { CallItem } from "../../store/chat";
import { Icon } from "../Icon";
import { callOriginKey } from "./helpers";
import { PastCall } from "./PastCall";
import "../../styles/audio.css";

export function CallBlock({
  item,
  activeId,
  sessionId,
  onJumpTo,
}: {
  item: CallItem;
  activeId: string;
  sessionId: string;
  onJumpTo?: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [page, setPage] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!page) return;
    const button = trigger.current;
    const thread = button?.closest<HTMLElement>(".chat-screen");
    if (thread) thread.inert = true;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !(event.target instanceof HTMLInputElement && event.target.type === "search") &&
        !page.closest("[inert]") &&
        !document.querySelector("dialog[open]")
      ) {
        event.stopImmediatePropagation();
        setPage(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (thread) thread.inert = false;
      button?.focus({ preventScroll: true });
    };
  }, [page]);
  const canPlay = item.audio.trim() !== "" && item.audio !== "incomplete" && item.callId !== "";
  const origin = t(callOriginKey(item.originKind));
  const available = canPlay || item.turns.length > 0 || item.items.length > 0;
  return (
    <>
      <button
        type="button"
        className="chat-card call-card bubble-arrival"
        ref={trigger}
        disabled={!available}
        onClick={(event) =>
          setPage(event.currentTarget.closest<HTMLElement>(".app-main") ?? document.body)
        }
      >
        <span className="call-icon">
          <Icon name="phone" size={18} />
        </span>
        <span className="call-info">
          <span className="call-title">
            {t("chat.callBlock", { duration: formatDuration(item.durationSeconds) })}
          </span>
          <span className="call-origin">
            {[item.ending === "interrupted" ? t("call.interrupted") : "", origin, item.originTitle].filter(Boolean).join(" · ")}
          </span>
        </span>
        <span className="record-at">{formatClock(item.at, locale)}</span>
        {available && <Icon name="chevronRight" size={16} />}
      </button>
      {page &&
        createPortal(
          <PastCall
            item={item}
            instanceId={activeId}
            sessionId={sessionId}
            playable={canPlay}
            onClose={() => setPage(null)}
            onJumpTo={onJumpTo}
          />,
          page,
        )}
    </>
  );
}
