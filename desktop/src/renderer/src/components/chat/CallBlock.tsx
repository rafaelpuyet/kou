import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { formatClock, formatDuration } from "../../lib/format";
import { toolDisplayName } from "../../lib/tools";
import { apiFor } from "../../session/manager";
import { eventKey, type CallItem } from "../../store/chat";
import { Icon, type IconName } from "../Icon";
import { callOriginKey } from "./helpers";
import { HighlightedText } from "./HighlightedText";
import { VoicePlayer } from "./MediaAttachment";
import "../../styles/audio.css";

const ITEM_ICONS: Record<string, IconName> = {
  view: "widget",
  question: "chat",
  approval: "key",
  handoff: "globe",
  progress: "clock",
};

function Transcript({
  item,
  instance,
  onClose,
  onJumpTo,
}: {
  item: CallItem;
  instance: string | null;
  onClose: () => void;
  onJumpTo?: (key: string) => void;
}) {
  const { t } = useI18n();
  const title = useId();
  const back = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const lines = [
    ...item.turns.map((turn, index) => ({
      at: turn.at,
      sent: null,
      id: `${turn.at}-${index}`,
      role:
        turn.role === "user" ? t("call.you") : turn.role === "tool" ? t("call.tool") : t("call.kou"),
      text: [turn.text, toolDisplayName(turn.tool, t), turn.detail].filter(Boolean).join(" · "),
      kind: turn.role,
    })),
    ...item.items.map((sent) => ({
      at: sent.at,
      sent,
      id: `item-${sent.id}`,
      role: t("call.sent"),
      text: sent.title || t("call.sent"),
      kind: "item",
    })),
  ].sort((a, b) => a.at - b.at);
  const needle = query.trim().toLocaleLowerCase();
  const visible = lines.filter((line) => line.text.toLocaleLowerCase().includes(needle));

  useEffect(() => {
    back.current?.focus();
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        visible.map((line) => `${line.role}\n${line.text}`).join("\n\n"),
      );
      setCopied(true);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return (
    <section className="record-page" aria-labelledby={title}>
      <header>
        <button
          ref={back}
          type="button"
          className="btn btn-ghost"
          onClick={onClose}
          aria-label={t("call.toChat")}
        >
          <Icon name="arrowLeft" size={18} />
          {t("chat.tabChat")}
        </button>
        <div>
          <h2 id={title}>{item.originTitle || t(callOriginKey(item.originKind))}</h2>
          <span>{t("chat.callBlock", { duration: formatDuration(item.durationSeconds) })}</span>
        </div>
      </header>
      {lines.length > 0 && (
        <div className="record-tools">
          <label>
            <Icon name="search" size={17} />
            <input
              type="search"
              value={query}
              aria-label={t("audio.find")}
              placeholder={t("audio.find")}
              onChange={(event) => {
                setQuery(event.target.value);
                setCopied(false);
                setFailed(false);
              }}
            />
          </label>
          <button
            type="button"
            className="btn btn-soft"
            disabled={!visible.length}
            onClick={() => void copy()}
          >
            <Icon name={copied ? "check" : "copy"} size={15} />
            {copied ? t("common.copied") : t("common.copy")}
          </button>
        </div>
      )}
      {failed && (
        <span className="error-text" role="alert">
          {t("common.error")}
        </span>
      )}
      {lines.length > 0 && (
        <div className="record-log">
          {!visible.length && (
            <p className="empty-note" role="status">
              {t("chat.searchNoResults")}
            </p>
          )}
          {visible.map((line) => (
            <div key={line.id} className={`record-turn is-${line.kind}`}>
              <strong>{line.role}</strong>
              {line.sent ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    onClose();
                    onJumpTo?.(eventKey(line.sent.id));
                  }}
                >
                  <Icon name={ITEM_ICONS[line.sent.kind] ?? "file"} size={14} />
                  <HighlightedText text={line.text} query={query.trim()} />
                </button>
              ) : (
                <p>
                  <HighlightedText text={line.text} query={query.trim()} />
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      {instance && (
        <div className="record-player">
          <VoicePlayer
            url={null}
            durationSeconds={item.durationSeconds}
            name={`Kou-${item.at}`}
            loadRecording={async () => (await apiFor(instance)).callAudio(item.callId)}
          />
        </div>
      )}
    </section>
  );
}

export function CallBlock({
  item,
  activeId,
  onJumpTo,
}: {
  item: CallItem;
  activeId: string;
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
          <Transcript
            item={item}
            instance={canPlay ? activeId : null}
            onClose={() => setPage(null)}
            onJumpTo={onJumpTo}
          />,
          page,
        )}
    </>
  );
}
