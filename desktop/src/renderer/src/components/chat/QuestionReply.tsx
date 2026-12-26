import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { formatDuration } from "../../lib/format";
import { useAppStore } from "../../store/app";
import { Icon } from "../Icon";
import { VoiceBars } from "../VoiceBars";
import { useVoiceRecording } from "./useVoiceRecording";

/** Free answer to one question, typed or spoken. Without `onSend` the text is only kept. */
export function QuestionReply({
  draftKey,
  value,
  placeholder,
  disabled,
  sending,
  voice: spoken = true,
  onChange,
  onRecord,
  onSend,
  onAudio,
}: {
  draftKey: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  sending: boolean;
  voice?: boolean;
  onChange: (value: string) => void;
  onRecord?: () => void;
  onSend?: () => void;
  onAudio: (audio: Uint8Array) => Promise<void>;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const voice = useVoiceRecording({ draftKey });
  const [transcribing, setTranscribing] = useState(false);

  useEffect(() => {
    if (disabled && voice.recording) voice.cancel();
  }, [disabled, voice.recording, voice.cancel]);

  const startVoice = async () => {
    onRecord?.();
    if (!(await voice.start())) toast(t("call.micDenied"), "error");
  };

  const resumeVoice = async () => {
    if (!(await voice.resume())) toast(t("call.micDenied"), "error");
  };

  const finishVoice = async () => {
    setTranscribing(true);
    try {
      const result = await voice.stop();
      if (result) await onAudio(result.bytes);
      voice.clearDraft();
    } catch (caught) {
      voice.restore();
      toast(caught instanceof Error && caught.message ? caught.message : t("common.error"), "error");
    } finally {
      setTranscribing(false);
    }
  };

  if (transcribing) {
    return (
      <div className="question-reply is-busy" role="status">
        <span className="spinner" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }
  if (voice.recording) {
    const pauseLabel = t(voice.paused ? "chat.resumeRecording" : "chat.pauseRecording");
    const finishLabel = t(onSend ? "chat.questionSend" : "chat.stopRecording");
    return (
      <div className="question-reply">
        <span className={`rec-dot${voice.paused ? " is-paused" : ""}`} aria-hidden="true" />
        <span className="rec-time">{formatDuration(voice.seconds)}</span>
        <VoiceBars levels={voice.levels} count={24} />
        <button type="button" className="icon-btn icon-btn-sm" aria-label={t("chat.cancelRecording")}
          title={t("chat.cancelRecording")} onClick={voice.cancel}>
          <Icon name="x" size={17} />
        </button>
        <button type="button" className="icon-btn icon-btn-sm" aria-label={pauseLabel} title={pauseLabel}
          onClick={() => (voice.paused ? void resumeVoice() : voice.pause())}>
          <Icon name={voice.paused ? "play" : "pause"} size={17} />
        </button>
        <button type="button" className="icon-btn icon-btn-sm question-send" aria-label={finishLabel}
          title={finishLabel} onClick={() => void finishVoice()}>
          <Icon name={onSend ? "arrowUp" : "check"} size={18} />
        </button>
      </div>
    );
  }
  return (
    <form
      className="question-reply"
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim()) onSend?.();
      }}
    >
      <input
        className="question-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={disabled}
      />
      {onSend && (value.trim() || !spoken) ? (
        <button type="submit" className="icon-btn icon-btn-sm question-send" aria-label={t("chat.questionSend")}
          title={t("chat.questionSend")} disabled={disabled || !value.trim()}>
          {sending ? <span className="spinner" /> : <Icon name="arrowUp" size={18} />}
        </button>
      ) : (
        <button type="button" className="icon-btn icon-btn-sm" aria-label={t("chat.questionDictate")}
          title={t("chat.questionDictate")} disabled={disabled} onClick={() => void startVoice()}>
          <Icon name="mic" size={18} />
        </button>
      )}
    </form>
  );
}
