import { useI18n } from "../../../i18n";
import { formatDuration } from "../../../lib/format";
import { decodeAudioPeaks, useAudioPlayer } from "../../../lib/voice";
import { Icon } from "../../Icon";
import { barHeight } from "../../VoiceBars";
import { useEffect, useState } from "react";

export interface VoicePlayerProps {
  url: string | null;
  loading?: boolean;
  error?: boolean;
  durationSeconds?: number;
  name?: string;
  peaks?: number[];
  loadRecording?: () => Promise<Blob>;
}

export const speeds = [1, 1.25, 1.5, 2, 0.75];

export function VoicePlayer({
  url,
  loading,
  error,
  durationSeconds,
  name,
  peaks,
  loadRecording,
}: VoicePlayerProps) {
  const { t } = useI18n();
  const player = useAudioPlayer(url, loadRecording);
  const [decoded, setDecoded] = useState<number[] | null>(null);
  const total = player.duration || durationSeconds || 0;
  const source = player.source;

  useEffect(() => {
    setDecoded(null);
    if (peaks?.length || !source || (durationSeconds ?? 0) > 600) return;
    let cancelled = false;
    void decodeAudioPeaks(source).then((computed) => {
      if (!cancelled && computed) setDecoded(computed);
    });
    return () => {
      cancelled = true;
    };
  }, [source, peaks, durationSeconds]);

  if (loading) {
    return (
      <div className="voice-bubble is-loading" role="status">
        <span className="spinner" />
        {t("common.loading")}
      </div>
    );
  }
  if (error || (!loadRecording && !url)) {
    return (
      <div className="attachment-missing">
        <Icon name="mic" size={14} />
        <span>{t("chat.attachmentMissing")}</span>
      </div>
    );
  }

  const samples = peaks?.length ? peaks : decoded;
  // Pair adjacent peaks on compact players while keeping the full timeline seekable.
  const bars = samples && samples.length > 48 && !loadRecording
    ? Array.from({ length: Math.ceil(samples.length / 2) }, (_, i) =>
        Math.max(samples[i * 2] ?? 0, samples[i * 2 + 1] ?? 0))
    : samples;
  const label = player.failed
    ? t("common.retry")
    : player.playing
      ? t(loadRecording ? "audio.pause" : "chat.pauseVoice")
      : t(loadRecording ? "chat.callPlay" : "chat.playVoice");
  const seekLabel = t(loadRecording ? "audio.seek" : "chat.seekVoice");
  const speed = t("chat.videoSpeed");

  return (
    <div className={`voice-bubble${player.playing ? " is-playing" : ""}`}>
      <button
        type="button"
        className="voice-play"
        aria-label={label}
        title={label}
        onClick={() => void player.toggle()}
        disabled={player.busy}
      >
        {player.busy ? (
          <span className="spinner" />
        ) : (
          <Icon name={player.failed ? "refresh" : player.playing ? "pause" : "play"} size={19} />
        )}
      </button>
      <div className="voice-body">
        <div className="voice-wave" title={player.duration ? seekLabel : label}>
          <svg aria-hidden="true" viewBox="0 0 208 32" preserveAspectRatio="none">
            {bars?.length ? (
              bars.map((peak, index) => {
                const width = 208 / bars.length;
                const x = (index + 0.5) * width;
                const height = (barHeight(peak ** 2) - 2) / 2;
                return (
                  <path
                    key={x}
                    d={`M${x} ${16 - height}v${height * 2}`}
                    strokeWidth={width * 0.55}
                    className={
                      (index + 0.5) * total < player.elapsed * bars.length ? "is-played" : undefined
                    }
                  />
                );
              })
            ) : (
              <g strokeDasharray="0.3 5">
                <path d="M1 16h206" strokeWidth="3" />
                {total > 0 && (
                  <path
                    className="is-played"
                    d={`M1 16h${(206 * player.elapsed) / total}`}
                    strokeWidth="3"
                  />
                )}
              </g>
            )}
          </svg>
          {player.duration > 0 && (
            <input
              className="audio-seek"
              type="range"
              min={0}
              max={player.duration}
              step={0.1}
              aria-label={seekLabel}
              aria-valuetext={formatDuration(player.elapsed)}
              value={player.elapsed}
              onChange={(event) => player.seek(event.target.valueAsNumber)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  player.seek(
                    Math.min(
                      total,
                      Math.max(0, player.elapsed + (event.key === "ArrowRight" ? 5 : -5)),
                    ),
                  );
                }
              }}
            />
          )}
        </div>
        <div className="voice-meta">
          <span className="voice-time">{formatDuration(player.elapsed)}</span>
          <span className="voice-duration">{formatDuration(total)}</span>
        </div>
      </div>
      <button
        type="button"
        className="audio-rate"
        title={speed}
        aria-label={`${speed} ${player.speed}×`}
        onClick={() =>
          player.setSpeed(speeds[(speeds.indexOf(player.speed) + 1) % speeds.length] ?? 1)
        }
      >
        {player.speed}×
      </button>
      {loadRecording && source && (
        <a
          className="icon-btn icon-btn-sm"
          href={source}
          download={name}
          aria-label={t("audio.save")}
          title={t("audio.save")}
        >
          <Icon name="download" size={16} />
        </a>
      )}
      {player.failed && (
        <span className="error-text" role="alert">
          {t("audio.error")}
        </span>
      )}
    </div>
  );
}
