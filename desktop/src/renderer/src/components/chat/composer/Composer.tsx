import { VoiceBars } from "../../VoiceBars";
import { getBridge } from "../../../lib/bridge";
import { formatBytes, formatDuration } from "../../../lib/format";
import { Icon } from "../../Icon";
import { KouGlass } from "../../KouGlass";
import { LEVEL_COUNT } from "../useVoiceRecording";
import { type ComposerProps, useComposer } from "./useComposer";

export function Composer(props: ComposerProps) {
  const {
    activeId,
    sessionId,
    pendingUpload,
    pendingTask,
    replyTo,
    inCall,
    onOpenTaskPicker,
    onClearUpload,
    onClearTask,
    onCancelReply,
  } = props;
  const {
    t,
    voice,
    text,
    menuOpen,
    setMenuOpen,
    textareaRef,
    attachRef,
    fileInputRef,
    imageInputRef,
    hasContent,
    updateText,
    send,
    onKeyDown,
    onPaste,
    onFileInput,
    startVoice,
    resumeVoice,
    stopAndSendVoice,
  } = useComposer(props);

  return (
    <div className="composer-wrap">
      <KouGlass className="composer">
        {replyTo && (
          <div className="composer-reply">
            <Icon name="reply" size={14} />
            <span className="composer-reply-body">
              <span className="composer-reply-label">
                {t("chat.replyTo", { name: replyTo.author === "user" ? t("chat.you") : t("chat.kou") })}
              </span>
              <span className="composer-reply-text">
                {replyTo.preview || t("chat.replyUnavailable")}
              </span>
            </span>
            <button
              type="button"
              className="composer-chip-remove"
              aria-label={t("chat.cancelReply")}
              title={t("chat.cancelReply")}
              onClick={onCancelReply}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        )}
        {!voice.recording && (pendingUpload || pendingTask) && (
          <div className="composer-chips">
            {pendingUpload && (
              <span className="composer-chip">
                {pendingUpload.isImage && pendingUpload.previewUrl ? (
                  <img
                    className="composer-chip-thumb"
                    src={pendingUpload.previewUrl}
                    alt=""
                  />
                ) : (
                  <Icon name={pendingUpload.isAudio ? "mic" : "file"} size={15} />
                )}
                <span className="composer-chip-name">{pendingUpload.name}</span>
                {!pendingUpload.isImage && (
                  <span className="composer-chip-size">
                    {formatBytes(pendingUpload.bytes.length)}
                  </span>
                )}
                <button
                  type="button"
                  className="composer-chip-remove"
                  aria-label={t("common.remove")}
                  title={t("common.remove")}
                  onClick={onClearUpload}
                >
                  <Icon name="x" size={13} />
                </button>
              </span>
            )}
            {pendingTask && (
              <span className="composer-reply composer-chip-task">
                <Icon name="task" size={14} />
                <span className="composer-reply-body">
                  <span className="composer-reply-label">{t("chat.taskAttachment")}</span>
                  <span className="composer-reply-text">{pendingTask.title}</span>
                </span>
                <button
                  type="button"
                  className="composer-chip-remove"
                  aria-label={t("common.remove")}
                  title={t("common.remove")}
                  onClick={onClearTask}
                >
                  <Icon name="x" size={13} />
                </button>
              </span>
            )}
          </div>
        )}

        {voice.recording ? (
          <div className={`recording-bar${voice.paused ? " is-paused" : ""}`}>
            <div className="rec-status" role="timer" aria-label={t(voice.paused ? "chat.recordingPaused" : "chat.recording")}>
              <span
                className={`rec-dot${voice.paused ? " is-paused" : ""}`}
                aria-hidden="true"
              />
              <span className="rec-time">{formatDuration(voice.seconds)}</span>
              {voice.paused && <span className="rec-label">{t("chat.recordingPaused")}</span>}
            </div>
            <VoiceBars levels={voice.levels} count={LEVEL_COUNT} />
            <div className="rec-actions">
              <button
                type="button"
                className="icon-btn"
                aria-label={t("chat.cancelRecording")}
                title={t("chat.cancelRecording")}
                onClick={voice.cancel}
              >
                <Icon name="x" size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={voice.paused ? t("chat.resumeRecording") : t("chat.pauseRecording")}
                title={voice.paused ? t("chat.resumeRecording") : t("chat.pauseRecording")}
                onClick={() => (voice.paused ? void resumeVoice() : voice.pause())}
              >
                <Icon name={voice.paused ? "play" : "pause"} size={18} />
              </button>
              <button
                type="button"
                className="composer-btn composer-action is-send"
                aria-label={t("audio.send")}
                title={t("audio.send")}
                onClick={stopAndSendVoice}
              >
                <Icon name="arrowUp" size={20} />
              </button>
            </div>
          </div>
        ) : (
          <div className="composer-row">
            <div className="composer-attach-wrap" ref={attachRef}>
              <button
                type="button"
                className="composer-btn composer-attach"
                aria-label={t("chat.attach")}
                title={t("chat.attach")}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <Icon name="plus" size={22} />
              </button>
              {menuOpen && (
                <div className="menu align-bottom composer-menu" role="menu">
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <Icon name="file" />
                    <span>{t("chat.attachFile")}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      imageInputRef.current?.click();
                    }}
                  >
                    <Icon name="image" />
                    <span>{t("chat.attachImage")}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      void getBridge()?.capture.open({ instanceId: activeId, sessionId });
                    }}
                  >
                    <Icon name="camera" />
                    <span>{t("chat.attachScreen")}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenTaskPicker();
                    }}
                  >
                    <Icon name="task" />
                    <span>{t("chat.attachTask")}</span>
                  </button>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                onChange={onFileInput}
              />
              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                onChange={onFileInput}
              />
            </div>
            <textarea
              ref={textareaRef}
              className="composer-input"
              rows={1}
              value={text}
              onChange={(event) => updateText(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={t(inCall ? "call.afterCall" : "chat.composerPlaceholder")}
              aria-label={t("chat.composerAria")}
            />
            {text.trim() || pendingUpload || pendingTask ? (
              <button
                type="button"
                className="composer-btn composer-action"
                aria-label={t("chat.send")}
                title={t("chat.send")}
                disabled={!hasContent}
                onClick={send}
              >
                <Icon name="arrowUp" size={20} />
              </button>
            ) : (
              <button
                type="button"
                className="composer-btn composer-action"
                aria-label={t("chat.recordVoice")}
                title={t("chat.recordVoice")}
                onClick={() => void startVoice()}
              >
                <Icon name="mic" size={20} />
              </button>
            )}
          </div>
        )}
      </KouGlass>
    </div>
  );
}
