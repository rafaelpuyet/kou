import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import "../styles/update-storm.css";

export function UpdateStorm({ version }: { version: string }) {
  const { t } = useI18n();
  return createPortal(
    <div className="update-storm" role="status" aria-live="assertive">
      <div className="update-storm-rain" aria-hidden="true" />
      <div className="update-storm-burst" aria-hidden="true" />
      <svg className="update-storm-bolt" viewBox="0 0 200 320" aria-hidden="true">
        <path d="M118 6 L54 170 L96 170 L72 314 L154 128 L108 128 L142 6 Z" />
      </svg>
      <div className="update-storm-flash" aria-hidden="true" />
      <div className="update-storm-label">
        <span>{t("update.applying")}</span>
        {version !== "" && <small>{t("update.toVersion", { version })}</small>}
      </div>
    </div>,
    document.body,
  );
}
