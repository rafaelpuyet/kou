import { useI18n } from "../../i18n";
import type { TurnSpan } from "../../lib/call/timeline";
import { formatDuration } from "../../lib/format";
import type { useAudioPlayer } from "../../lib/voice";
import { Icon } from "../Icon";
import { speeds } from "./media/voice";

/** Plays the recording of a call over a bar that shows who spoke and when. */
export function CallPlayer({
  player,
  total,
  voices,
  onPlay,
}: {
  player: ReturnType<typeof useAudioPlayer>;
  total: number;
  voices: { role: string; span?: TurnSpan }[];
  onPlay: () => void;
}) {
  const { t } = useI18n();
  const percent = (seconds: number) => `${Math.min(100, (seconds / Math.max(1, total)) * 100)}%`;
  const label = t(player.failed ? "common.retry" : player.playing ? "audio.pause" : "chat.callPlay");
  const speed = t("chat.videoSpeed");
  const step = (by: number) => player.seek(Math.min(total, Math.max(0, player.elapsed + by)));
  return (
    <div className="record-player">
      <div className="record-track">
        {voices.map(({ role, span }) =>
          span && span.end > span.start ? (
            <i key={`${role}-${span.start}`} className={`is-${role}`} style={{ left: percent(span.start), width: percent(span.end - span.start) }} />
          ) : null,
        )}
        <b style={{ left: percent(player.elapsed) }} />
        <input
          type="range"
          min={0}
          max={total}
          step={0.1}
          disabled={!player.duration}
          aria-label={t("audio.seek")}
          aria-valuetext={formatDuration(player.elapsed)}
          value={player.elapsed}
          onChange={(event) => player.seek(event.target.valueAsNumber)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            step(event.key === "ArrowRight" ? 5 : -5);
          }}
        />
      </div>
      <div className="record-controls">
        <span className="call-time">{t("audio.position", { now: formatDuration(player.elapsed), total: formatDuration(total) })}</span>
        <button
          type="button"
          className="record-play"
          aria-label={label}
          title={label}
          disabled={player.busy}
          onClick={() => { onPlay(); void player.toggle(); }}
        >
          {player.busy ? <span className="spinner" /> : <Icon name={player.failed ? "refresh" : player.playing ? "pause" : "play"} size={22} />}
        </button>
        <button
          type="button"
          className="audio-rate"
          title={speed}
          aria-label={`${speed} ${player.speed}×`}
          onClick={() => player.setSpeed(speeds[(speeds.indexOf(player.speed) + 1) % speeds.length] ?? 1)}
        >
          {player.speed}×
        </button>
      </div>
      {player.failed && <span className="error-text" role="alert">{t("audio.error")}</span>}
    </div>
  );
}
