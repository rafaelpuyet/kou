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
  peaks?: number[];
}

/** What stands in for the wave until the recording can be read. */
const RESTING_WAVE = Array.from({ length: 48 }, (_, index) => 0.45 + 0.2 * Math.sin(index * 0.9) * Math.sin(index * 0.23));

export const speeds = [1, 1.25, 1.5, 2, 0.75];

export function VoicePlayer({
  url,
  loading,
  error,
  durationSeconds,
  peaks,
}: VoicePlayerProps) {
  const { t } = useI18n();
  const player = useAudioPlayer(url);
  const [decoded, setDecoded] = useState<number[] | null>(null);
  const total = player.duration || durationSeconds || 0;
  const active = player.playing || player.elapsed > 0;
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
  if (error || !url) {
    return (
      <div className="attachment-missing">
        <Icon name="mic" size={14} />
        <span>{t("chat.attachmentMissing")}</span>
      </div>
    );
  }

  const known = peaks?.length ? peaks : decoded;
  const samples = known?.length ? known : RESTING_WAVE;
  // Pair adjacent peaks on compact players while keeping the full timeline seekable.
  const bars = samples.length > 48
    ? Array.from({ length: Math.ceil(samples.length / 2) }, (_, i) =>
        Math.max(samples[i * 2] ?? 0, samples[i * 2 + 1] ?? 0))
    : samples;
  const label = player.failed
    ? t("common.retry")
    : player.playing
      ? t("chat.pauseVoice")
      : t("chat.playVoice");
  const seekLabel = t("chat.seekVoice");
  const speed = t("chat.videoSpeed");

  return (
    <div className={`voice-bubble${active ? " is-active" : ""}`}>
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
          <svg
            key={known?.length ? "known" : "resting"}
            className={known?.length ? undefined : "is-resting"}
            aria-hidden="true"
            viewBox="0 0 208 32"
            preserveAspectRatio="none"
          >
            {bars.map((peak, index) => {
              const x = ((index + 0.5) * 208) / bars.length;
              const height = (barHeight(peak ** 2) - 2) / 2;
              return (
                <path
                  key={x}
                  d={`M${x} ${16 - height}v${height * 2}`}
                  className={
                    (index + 0.5) * total < player.elapsed * bars.length ? "is-played" : undefined
                  }
                />
              );
            })}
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
          <span>{active || total > 0 ? formatDuration(active ? player.elapsed : total) : ""}</span>
          {active && (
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
          )}
        </div>
      </div>
      {player.failed && (
        <span className="error-text" role="alert">
          {t("audio.error")}
        </span>
      )}
    </div>
  );
}
