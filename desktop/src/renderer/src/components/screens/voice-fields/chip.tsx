import type { LocalModelStatus } from "../../../api/models";
import { useI18n } from "../../../i18n";

export function statusForModel(
  status: LocalModelStatus | undefined,
  model: string,
): LocalModelStatus | undefined {
  if (!status) return undefined;
  if (model !== "" && status.model !== "" && status.model !== model) {
    return { state: "idle", progress: null, model, error: "" };
  }
  return status;
}

export function ModelStatusChip({
  status,
  onRetry,
}: {
  status: LocalModelStatus | undefined;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  if (!status) return null;
  const label =
    status.state === "downloading"
      ? typeof status.progress === "number"
        ? t("settings.modelDownloadingPercent", {
            percent: Math.round(Math.max(0, Math.min(1, status.progress)) * 100),
          })
        : t("settings.modelDownloading")
      : status.state === "ready"
        ? t("settings.modelReady")
        : status.state === "error"
          ? t("settings.modelError")
          : t("settings.modelIdle");
  return (
    <span className="voice-status">
      <span
        className={`chip${
          status.state === "ready"
            ? " chip-accent"
            : status.state === "idle" || status.state === "error"
              ? " is-muted"
              : ""
        }`}
      >
        {status.state === "downloading" ? <span className="spinner" aria-hidden="true" /> : null}
        {label}
      </span>
      {status.state === "downloading" && typeof status.progress === "number" && (
        <progress className="voice-download" value={status.progress} max={1} aria-label={label} />
      )}
      {status.state === "error" && onRetry ? (
        <button type="button" className="btn btn-soft btn-sm" onClick={onRetry}>
          {t("settings.modelRetry")}
        </button>
      ) : null}
      {status.state === "error" && status.error ? (
        <span className="field-hint">{status.error}</span>
      ) : null}
    </span>
  );
}
