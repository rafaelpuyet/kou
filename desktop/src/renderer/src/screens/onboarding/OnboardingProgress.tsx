import { useEffect, useState } from "react";
import type { KouApi } from "../../api/client";
import type { LocalModelStatus } from "../../api/models";
import { ModelStatusChip } from "../../components/screens/VoiceFields";
import { useI18n } from "../../i18n";

const HEIGHTS = [30, 14, 34];

export function OnboardingStars({ labels, current, label }: { labels: string[]; current: number; label: string }) {
  const at = (index: number) => ({ x: 60 + index * 120, y: HEIGHTS[index % HEIGHTS.length]! });
  const width = 120 * labels.length;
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

/** Local models still on their way; setup does not wait for them. */
export function OnboardingDownloads({ api, onRetry }: { api: KouApi; onRetry: () => void }) {
  const { t } = useI18n();
  const [models, setModels] = useState<Array<{ name: string; status: LocalModelStatus }>>([]);
  useEffect(() => {
    let stopped = false;
    const load = async () => {
      const settings = await api.settings().catch(() => null);
      if (stopped || !settings) return;
      const { voice, memory } = settings;
      setModels(
        [
          { name: t("settings.voiceOutput"), status: voice.models.tts },
          { name: t("settings.voiceStt"), status: voice.models.stt },
          { name: t("settings.memoryEmbedding"), status: memory.models.embedder },
          { name: t("settings.memoryReranker"), status: memory.models.reranker },
        ].filter(({ status }) => status.state === "downloading" || status.state === "error"),
      );
    };
    void load();
    const timer = setInterval(() => void load(), 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [api, t]);
  if (models.length === 0) return null;
  return (
    <details className="welcome-downloads">
      <summary>{t("welcome.downloading", { count: models.length })}</summary>
      {models.map(({ name, status }) => (
        <div key={name}>
          <span>{name}</span>
          <ModelStatusChip status={status} onRetry={onRetry} />
        </div>
      ))}
    </details>
  );
}
