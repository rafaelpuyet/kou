import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { formatClock, formatDueDate } from "../../lib/format";
import { copyText } from "../../lib/media";
import { Markdown, normalizeMarkdown } from "../../lib/markdown";
import { discardOutbox, retryOutbox } from "../../session/manager";
import { useAppStore } from "../../store/app";
import type { AssistantMessageItem, UserMessageItem } from "../../store/chat";
import { Icon } from "../Icon";
import { HighlightedText } from "./HighlightedText";
import { LocalUploadPreview, MediaAttachment, type OpenImageHandler } from "./MediaAttachment";
import {
  isPlainMessage,
  isRichText,
  matchesQuery,
  mediaKind,
  messageDisplayText,
  reactionOf,
} from "./helpers";

interface MessageBubbleProps {
  item: UserMessageItem | AssistantMessageItem;
  activeId: string;
  sessionId: string;
  side: "own" | "other";
  /** False inside a run of messages, whose last one says the time. */
  showTime?: boolean;
  searchQuery: string;
  onOpenImage: OpenImageHandler;
  quoted?: { key: string; author: "user" | "other"; preview: string } | null;
  replyMissing?: boolean;
  onReply?: () => void;
  onJumpTo?: (key: string) => void;
}

export function MessageBubble(props: MessageBubbleProps) {
  const { item } = props;
  const upload = item.kind === "user" ? item.localUpload : null;
  const files = item.attachments.filter((attachment) => {
    const kind = mediaKind(attachment.mime, attachment.name);
    return kind === "audio" || kind === "file" || kind === "pdf";
  });
  const standaloneUpload =
    upload &&
    (upload.voiceDuration !== undefined ||
      ["audio", "file", "pdf"].includes(mediaKind(upload.mime, upload.name)));
  if (!files.length && !standaloneUpload) return <MessagePart {...props} />;

  const visuals = item.attachments.filter((attachment) => !files.includes(attachment));
  const transcript =
    item.kind === "user" &&
    !visuals.length &&
    (upload?.voiceDuration !== undefined ||
      (upload && mediaKind(upload.mime, upload.name) === "audio") ||
      files.some((file) => mediaKind(file.mime, file.name) === "audio"));
  const parts: (UserMessageItem | AssistantMessageItem)[] = [];
  const text = item.kind === "user" ? messageDisplayText(item.text) : item.text;
  const separateText = text.trim() && !transcript;
  if (separateText || visuals.length || (upload && !standaloneUpload)) {
    parts.push({
      ...item,
      attachments: visuals,
      ...(item.kind === "user" && standaloneUpload ? { localUpload: null } : {}),
    });
  }
  if (item.kind === "user" && standaloneUpload) {
    parts.push({ ...item, attachments: [], text: transcript ? item.text : "" });
  }
  const firstAudio = files.find((file) => mediaKind(file.mime, file.name) === "audio");
  for (const file of files) {
    parts.push({
      ...item,
      attachments: [file],
      text: transcript && !upload && firstAudio === file ? item.text : "",
      ...(item.kind === "user" ? { localUpload: null } : {}),
    });
  }
  if (parts.length === 1) return <MessagePart {...props} />;
  return (
    <div className="media-stack">
      {parts.map((part, index) => (
        <MessagePart
          {...props}
          key={part.attachments[0]?.path ?? (index ? "upload" : "main")}
          item={part}
          quoted={index === 0 ? props.quoted : null}
          replyMissing={index === 0 && props.replyMissing}
          first={index === 0}
          last={index === parts.length - 1}
        />
      ))}
    </div>
  );
}

function MessagePart({
  first = true,
  last = true,
  item,
  activeId,
  sessionId,
  side,
  showTime = true,
  searchQuery,
  onOpenImage,
  quoted = null,
  replyMissing = false,
  onReply,
  onJumpTo,
}: MessageBubbleProps & { first?: boolean; last?: boolean }) {
  const { t, locale } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const isUser = item.kind === "user";
  const user = isUser ? item : null;
  const assistant = isUser ? null : (item as AssistantMessageItem);

  const displayText = isUser ? messageDisplayText(item.text) : item.text;
  const localUpload = user?.localUpload ?? null;
  const hasAudio =
    item.attachments.some(
      (attachment) => mediaKind(attachment.mime, attachment.name) === "audio",
    ) ||
    Boolean(
      localUpload &&
        (mediaKind(localUpload.mime, localUpload.name) === "audio" ||
          localUpload.voiceDuration !== undefined),
    );

  const failed = user?.state === "failed";
  const pending = Boolean(user?.pending) || user?.state === "queued" || user?.state === "sending";

  let statusLabel: string | null = null;
  if (user && pending) {
    if (user.localUpload && typeof user.progress === "number") {
      statusLabel = t("chat.uploading", { percent: Math.round(user.progress * 100) });
    } else if (user.state === "sending") {
      statusLabel = t("chat.sending");
    } else {
      statusLabel = t("chat.queued");
    }
  }

  const copyValue = displayText.trim();
  const handleCopy = () => {
    if (!copyValue) return;
    void copyText(copyValue);
    toast(t("common.copied"), "success");
  };

  const reaction = reactionOf(item);
  const clock = formatClock(item.at, locale);
  const clockShown = clock !== "" && last && showTime;
  const taskDue = (due: string): string => formatDueDate(due, locale);
  const rich = Boolean(assistant && isRichText(normalizeMarkdown(assistant.text)));
  const highlightPlain =
    Boolean(searchQuery.trim()) &&
    Boolean(assistant) &&
    matchesQuery(assistant?.text ?? "", searchQuery) &&
    isPlainMessage(assistant?.text ?? "");

  const [showActions, setShowActions] = useState(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  function hover(inside: boolean) {
    window.clearTimeout(hoverTimer.current);
    if (inside !== showActions) {
      hoverTimer.current = window.setTimeout(() => setShowActions(inside), inside ? 460 : 140);
    }
  }

  const bubbleClasses = [
    "bubble",
    side === "own" ? "bubble-own" : "bubble-other",
    "bubble-arrival",
    !quoted &&
    !replyMissing &&
    !user?.todo &&
    !localUpload &&
    !item.attachments.length &&
    !failed &&
    !pending &&
    displayText.length <= 48 &&
    !displayText.includes("\n") &&
    isPlainMessage(displayText)
      ? "is-brief"
      : null,
    hasAudio ? "is-audio" : null,
    rich ? "is-rich" : null,
    pending ? "is-pending" : null,
    failed ? "is-failed" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={bubbleClasses}
      onPointerEnter={(event) => { if (event.pointerType !== "touch") hover(true); }}
      onPointerLeave={() => hover(false)}
    >
      {quoted && (
        <button
          type="button"
          className="bubble-quote"
          onClick={(event) => {
            event.stopPropagation();
            onJumpTo?.(quoted.key);
          }}
        >
          <span className="bubble-quote-author">
            {quoted.author === "user" ? t("chat.you") : t("chat.kou")}
          </span>
          <span className="bubble-quote-text">{quoted.preview}</span>
        </button>
      )}
      {!quoted && replyMissing && (
        <span className="bubble-quote is-missing">{t("chat.replyUnavailable")}</span>
      )}
      {first && user?.todo && (
        <div className="bubble-task">
          <span className="bubble-task-label">{t("chat.taskAttachment")}</span>
          <span className="bubble-task-title">{user.todo.title}</span>
          {user.todo.due && (
            <span className="bubble-task-due">
              {t("chat.taskDue", { date: taskDue(user.todo.due) })}
            </span>
          )}
        </div>
      )}
      {localUpload && (
        <div className="bubble-attachments">
          <LocalUploadPreview upload={localUpload} onOpenImage={onOpenImage} />
        </div>
      )}
      {item.attachments.length > 0 && (
        <div className="bubble-attachments">
          {item.attachments.map((attachment) => (
            <MediaAttachment
              key={attachment.path}
              instanceId={activeId}
              attachment={attachment}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      )}

      {displayText &&
        (isUser ? (
          hasAudio ? (
            <details
              className="voice-transcription"
              open={Boolean(searchQuery.trim() && matchesQuery(displayText, searchQuery))}
            >
              <summary>
                {t("chat.transcription")}
                <Icon name="chevronDown" size={13} />
              </summary>
              <div className="bubble-text">
                <HighlightedText text={displayText} query={searchQuery} />
              </div>
            </details>
          ) : (
            <div className="bubble-text">
              <HighlightedText text={displayText} query={searchQuery} />
            </div>
          )
        ) : highlightPlain ? (
          <div className="bubble-text">
            <HighlightedText text={displayText} query={searchQuery} />
          </div>
        ) : (
          <div className="bubble-markdown">
            <Markdown text={displayText} />
          </div>
        ))}

      {last && failed && (
        <div className="bubble-failed">
          <span className="error-text">{user?.error || t("chat.uploadFailed")}</span>
          <div className="bubble-failed-actions">
            <button
              type="button"
              className="btn btn-soft btn-sm"
              onClick={() => {
                if (user?.localId) retryOutbox(activeId, sessionId, user.localId);
              }}
            >
              {t("chat.retry")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                if (user?.localId) discardOutbox(activeId, sessionId, user.localId);
              }}
            >
              {t("chat.discard")}
            </button>
          </div>
        </div>
      )}

      {(clockShown || (last && statusLabel)) && (
        <div className="bubble-meta">
          {statusLabel && <span className="bubble-status">{statusLabel}</span>}
          {clockShown && <span className="bubble-clock">{clock}</span>}
        </div>
      )}

      {last && reaction && (
        <span className="reaction-pill" title={t("chat.reaction")}>
          {reaction}
        </span>
      )}

      {(copyValue || onReply || (clock && !clockShown)) && (
        <div className={`bubble-actions${showActions ? " is-visible" : ""}`}>
          {clock && !clockShown && <span className="bubble-actions-clock">{clock}</span>}
          {onReply && (
            <button
              type="button"
              className="bubble-action bubble-reply"
              aria-label={t("chat.reply")}
              title={t("chat.reply")}
              onClick={(event) => {
                event.stopPropagation();
                onReply();
              }}
            >
              <Icon name="reply" size={14} />
            </button>
          )}
          {copyValue && (
            <button
              type="button"
              className="bubble-action bubble-copy"
              aria-label={t("chat.copyMessage")}
              title={t("chat.copyMessage")}
              onClick={(event) => {
                event.stopPropagation();
                handleCopy();
              }}
            >
              <Icon name="copy" size={13} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
