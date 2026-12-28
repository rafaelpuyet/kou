import { ApiError, TimeoutError } from "../api/client";
import { useI18n } from "../i18n";
import { useAppStore } from "../store/app";
import { useSessionsStore } from "../store/sessions";
import { Icon } from "./Icon";

/** What a section shows when it could not load at all. It blames the connection only when that is known. */
export function ErrorState({ title, cause, onRetry }: { title: string; cause?: unknown; onRetry: () => void }) {
  const { t } = useI18n();
  const instance = useAppStore((state) => state.instances.find((item) => item.id === state.activeId));
  const status = useSessionsStore((state) => (instance ? state.byInstance[instance.id]?.status : undefined));
  const answered = cause instanceof ApiError;
  const unpaired = answered ? cause.status === 401 : status === "unpaired";
  const unreachable = !answered && !unpaired
    && (status === "offline" || (cause instanceof TypeError && /fetch|network/i.test(cause.message)));

  let reason = t("error.sectionHint");
  if (unpaired) reason = t("error.401");
  else if (unreachable && instance?.mode === "local") reason = t("error.unreachableLocal");
  else if (unreachable) reason = t(navigator.onLine ? "error.unreachable" : "error.noInternet");
  else if (answered) reason = t("error.serverStatus", { status: cause.status });
  else if (cause instanceof TimeoutError) reason = cause.message;

  return (
    <div className="error-state" role="alert">
      <Icon name={unreachable ? "wifiOff" : "alert"} size={32} />
      <strong>{title}</strong>
      <p>{reason}</p>
      {!unpaired && (
        <button type="button" className="btn btn-soft btn-sm" onClick={onRetry}>
          {t("common.retry")}
        </button>
      )}
    </div>
  );
}
