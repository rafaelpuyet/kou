import { Icon } from "./Icon";
import { useI18n } from "../i18n";
import { useUpdateStore } from "../store/update";
import "../styles/update-banner.css";

export function UpdateBanner() {
  const { t } = useI18n();
  const status = useUpdateStore((state) => state.status);
  const storm = useUpdateStore((state) => state.storm);
  const apply = useUpdateStore((state) => state.apply);
  if (!status?.available) return null;
  const downloading = status.state === "downloading";
  const applying = status.state === "applying" || storm;
  const ready = status.state === "ready" && status.canUpdate;
  const label = applying
    ? t("update.applying")
    : downloading
      ? t("update.downloading")
      : t("update.available", { version: status.latest ?? "" });
  return (
    <div className="sidebar-update">
      <button
        type="button"
        className="sidebar-update-button"
        disabled={!ready || applying}
        onClick={() => void apply()}
      >
        <Icon name={downloading || applying ? "refresh" : "download"} size={16} />
        <span>{label}</span>
      </button>
      {status.state === "failed" && status.error && (
        <span className="sidebar-update-error">{t("update.failed")}</span>
      )}
    </div>
  );
}
