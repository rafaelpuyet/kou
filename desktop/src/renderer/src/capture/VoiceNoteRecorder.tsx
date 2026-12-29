import { useEffect, useState } from "react";
import type { RecordingResult } from "../lib/voice";
import { useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import { useVoiceRecording } from "../components/chat/useVoiceRecording";

interface VoiceNoteRecorderProps {
  value: RecordingResult | null;
  disabled?: boolean;
  onChange: (value: RecordingResult | null) => void;
  onRecordingChange?: (recording: boolean) => void;
}

const LIVE_BARS = 36;
const BAR_IDS = Array.from({ length: LIVE_BARS }, (_, position) => `bar-${position}`);

export function VoiceNoteRecorder({
  value,
  disabled = false,
  onChange,
  onRecordingChange,
}: VoiceNoteRecorderProps) {
  const { t } = useI18n();
  const voice = useVoiceRecording();
  const [starting, setStarting] = useState(false);
  const [preview, setPreview] = useState<HTMLAudioElement>();
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!value) {
      setPreview(undefined);
      return;
    }
    const src = URL.createObjectURL(new Blob([value.bytes as BlobPart], { type: value.mime }));
    const player = new Audio(src);
    player.onplay = () => setPlaying(true);
    player.onpause = () => setPlaying(false);
    setPreview(player);
    return () => {
      player.pause();
      player.onplay = null;
      player.onpause = null;
      setPlaying(false);
      URL.revokeObjectURL(src);
    };
  }, [value]);

  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onRecordingChange?.(voice.recording || starting);
  }, [voice.recording, starting, onRecordingChange]);

  const start = async () => {
    if (disabled || starting) return;
    setError(null);
    preview?.pause();
    setStarting(true);
    try {
      if (await voice.start()) onChange(null);
      else setError(t("capture.voiceDenied"));
    } catch {
      setError(t("capture.voiceDenied"));
    } finally {
      setStarting(false);
    }
  };

  const stop = async () => {
    setStarting(true);
    const result = await voice.stop();
    setStarting(false);
    if (result) onChange(result);
  };

  const discard = () => {
    if (voice.recording) voice.cancel();
    setError(null);
    onChange(null);
  };

  const liveBars =
    voice.levels.length >= LIVE_BARS
      ? voice.levels.slice(-LIVE_BARS)
      : [...Array.from({ length: LIVE_BARS - voice.levels.length }, () => 0), ...voice.levels];

  return (
    <div className="capture-voice">
      <span className="field-label">{t("capture.voice")}</span>
      {starting ? (
        <span className="spinner" role="status" aria-label={t("common.loading")} />
      ) : voice.recording ? (
        <div className="capture-voice-live">
          <span className="capture-voice-time">{`${Math.floor(voice.seconds)}s`}</span>
          <div className="capture-voice-bars" aria-hidden="true">
            {liveBars.map((level, position) => (
              <span
                key={BAR_IDS[position] ?? `bar-${position}`}
                className="capture-voice-bar"
                style={{ height: `${Math.max(10, Math.round(level * 100))}%` }}
              />
            ))}
          </div>
          <div className="capture-voice-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void stop()}>
              <Icon name="stop" size={14} />
              <span>{t("capture.voiceStop")}</span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={discard}>
              {t("capture.voiceCancel")}
            </button>
          </div>
        </div>
      ) : value ? (
        <div className="capture-voice-result">
          <div className="capture-voice-summary">
            <button
              type="button"
              className="btn btn-soft btn-sm"
              aria-pressed={playing}
              aria-label={t("capture.previewVoice")}
              disabled={disabled || !preview}
              onClick={() => {
                if (playing) preview?.pause();
                else void preview?.play().catch(() => setError(t("common.error")));
              }}
            >
              <Icon name={playing ? "pause" : "play"} size={15} />
              <span>{t("capture.voiceRecorded", { seconds: value.seconds })}</span>
            </button>
          </div>
          <div className="capture-voice-actions">
            <button
              type="button"
              className="btn btn-soft btn-sm"
              disabled={disabled}
              onClick={() => void start()}
            >
              <Icon name="mic" size={14} />
              <span>{t("capture.voiceRecord")}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={disabled}
              onClick={discard}
            >
              {t("capture.voiceCancel")}
            </button>
          </div>
        </div>
      ) : (
        <div className="capture-voice-idle">
          <button
            type="button"
            className="icon-btn"
            disabled={disabled}
            title={t("capture.voice")}
            aria-label={t("capture.voice")}
            onClick={() => void start()}
          >
            <Icon name="mic" size={19} />
          </button>
        </div>
      )}
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
