import { useI18n } from "../i18n";
import { Icon } from "./Icon";

/** What a section shows when it could not load at all. */
export function ErrorState({ title, hint, onRetry }: { title: string; hint?: string; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="error-state" role="alert">
      <Icon name="alert" size={20} />
      <div>
        <strong>{title}</strong>
        {hint !== "" && <p>{hint ?? t("error.sectionHint")}</p>}
        {onRetry && (
          <button type="button" className="btn btn-soft btn-sm" onClick={onRetry}>
            {t("common.retry")}
          </button>
        )}
      </div>
    </div>
  );
}
