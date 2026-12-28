import type { SetupDownload } from "../../api/models";
import { Icon } from "../../components/Icon";
import { ModelStatusChip } from "../../components/screens/VoiceFields";
import { useI18n } from "../../i18n";

const HEIGHTS = [30, 14, 34];

export function OnboardingStars({ labels, current, label }: { labels: string[]; current: number; label: string }) {
  const at = (index: number) => ({ x: 80 + index * 160, y: HEIGHTS[index % HEIGHTS.length]! });
  const width = 160 * labels.length;
  return (
    <div
      className="welcome-stars"
      role="progressbar"
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={labels.length}
      aria-valuenow={current + 1}
    >
      <svg width={width} height="66" viewBox={`0 0 ${width} 66`} aria-hidden="true">
        {labels.slice(1).map((name, index) => (
          <path
            key={name}
            className={index < current ? "is-done" : undefined}
            d={`M${at(index).x} ${at(index).y}L${at(index + 1).x} ${at(index + 1).y}`}
          />
        ))}
        {labels.map((name, index) => (
          <g key={name} className={index < current ? "is-done" : index === current ? "is-current" : undefined}>
            {index < current ? (
              <path
                transform={`translate(${at(index).x} ${at(index).y}) scale(.62)`}
                d="M0 -20Q1 -1 20 0Q1 1 0 20Q-1 1 -20 0Q-1 -1 0 -20"
              />
            ) : (
              <circle cx={at(index).x} cy={at(index).y} r="4.5" />
            )}
            <text x={at(index).x} y="62" textAnchor="middle">{name}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

const DOWNLOADS = {
  tts: ["settings.voiceOutput", "welcome.downloadingVoice"],
  stt: ["settings.voiceStt", "welcome.downloadingHearing"],
  embedder: ["settings.memoryEmbedding", "welcome.downloadingMemory"],
  reranker: ["settings.memoryReranker", "welcome.downloadingMemory"],
} as const;

/** Local models still on their way; setup does not wait for them. */
export function OnboardingDownloads({ downloads, onRetry }: { downloads: SetupDownload[]; onRetry: () => void }) {
  const { t } = useI18n();
  const known = downloads.filter((item) => item.state !== "idle" && Object.hasOwn(DOWNLOADS, item.id));
  const pending = known.filter((item) => item.state !== "ready");
  const current = pending.find((item) => item.state === "downloading" && !item.queued) ?? pending[0];
  if (!current) return null;
  const names = (item: SetupDownload) => DOWNLOADS[item.id as keyof typeof DOWNLOADS];
  return (
    <details className="welcome-downloads">
      <summary>
        <progress value={current.progress ?? 0} max={1} aria-hidden="true" />
        {t(current.state === "error" ? "welcome.downloadFailed" : names(current)[1])}
        <Icon name="chevronDown" size={14} />
      </summary>
      <div>
        {known.map((item) => (
          <div key={item.id}>
            <span>{t(names(item)[0])}</span>
            {item.queued ? <span>{t("welcome.queued")}</span> : <ModelStatusChip status={item} onRetry={onRetry} />}
          </div>
        ))}
      </div>
    </details>
  );
}
