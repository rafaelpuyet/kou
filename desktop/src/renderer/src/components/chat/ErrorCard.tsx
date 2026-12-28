import { useState } from "react";
import { useI18n } from "../../i18n";
import { retryTurn } from "../../session/manager";
import { useAppStore } from "../../store/app";
import type { ErrorItem } from "../../store/chat";
import { Icon } from "../Icon";
import {
  errorCanRetry,
  errorIconName,
  errorShowsChangeModel,
  errorTextKey,
  errorTitleKey,
} from "./helpers";

export function ErrorCard({
  item,
  activeId,
  sessionId,
}: {
  item: ErrorItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const openSettings = useAppStore((state) => state.openSettings);
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const key = errorTextKey(item.error);
  const detail = item.error.message.trim();
  const known = key !== null && key !== "chat.errorUnknown";
  const expandable = detail !== "" && (known || detail.length > 135 || detail.includes("\n"));
  const message = known ? t(key) : (!expandable && detail) || t("chat.errorUnknown");
  const title = t(errorTitleKey(item.error));
  const icon = errorIconName(item.error);
  const canRetry = errorCanRetry(item.error);
  const showChangeModel = errorShowsChangeModel(item.error);

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    setRetryFailed(false);
    try {
      await retryTurn(activeId, sessionId, item.userMessageId);
    } catch {
      setRetrying(false);
      setRetryFailed(true);
    }
  }

  return (
    <div className="error-card bubble-arrival" data-code={item.error.code}>
      <div className="error-card-head" role="status">
        <span className="error-card-icon" aria-hidden="true">
          <Icon name={icon} size={20} />
        </span>
        <div className="error-card-text">
          <span className="error-card-title">{title}</span>
          <span className="error-card-message">{message}</span>
        </div>
      </div>
      {expandable && (
        <details className="error-detail">
          <summary>
            <Icon name="chevronRight" size={14} />
            {t("chat.errorDetails")}
          </summary>
          <p>{detail}</p>
        </details>
      )}
      {retryFailed ? (
        <span className="error-card-hint" role="alert">
          {t("chat.retryFailed")}
        </span>
      ) : null}
      {(canRetry || showChangeModel) && (
        <div className="error-card-actions">
          {canRetry ? (
            <button
              type="button"
              className="error-action"
              disabled={retrying}
              onClick={() => void retry()}
            >
              {retrying ? (
                <span className="spinner" aria-hidden="true" />
              ) : (
                <Icon name="refresh" size={14} />
              )}
              <span>{t("chat.retryTurn")}</span>
            </button>
          ) : null}
          {showChangeModel ? (
            <button
              type="button"
              className="error-action"
              onClick={() => openSettings("agent")}
            >
              <Icon name="cpu" size={14} />
              <span>{t("chat.errorChangeModel")}</span>
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
