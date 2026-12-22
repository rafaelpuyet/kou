import { useI18n } from "../../i18n";
import { formatCountdown } from "../../lib/format";
import { handoffState } from "../../lib/handoff";
import { useHandoffStore } from "../../store/handoff";
import type { HandoffItem } from "../../store/chat";
import { Icon } from "../Icon";
import { useNow } from "./useNow";

export function HandoffCard({
  item,
  activeId,
  sessionId,
}: {
  item: HandoffItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const open = useHandoffStore((state) => state.open);
  const { handoff } = item;
  const state = handoffState(handoff);
  const pending = state === "pending";
  const now = useNow(pending, 1000);
  const remaining = pending ? Math.max(0, handoff.expiresAt - now) : null;
  const statusLine =
    state === "confirmed"
      ? t("chat.handoffConfirmed")
      : state === "expired"
        ? t("chat.handoffExpired")
        : state === "cancelled"
          ? t("chat.handoffCancelled")
          : null;

  return (
    <div className={`chat-card handoff-card bubble-arrival${pending ? "" : " is-closed"}`}>
      <div className="question-head">
        <span className="card-label">
          <Icon name="globe" size={14} />
          <span>{t("chat.handoffTitle")}</span>
        </span>
        {remaining !== null && (
          <span className="question-countdown">
            <Icon name="clock" size={13} />
            <span>
              {remaining > 0
                ? t("chat.handoffExpiresIn", { time: formatCountdown(remaining) })
                : t("chat.handoffWaiting")}
            </span>
          </span>
        )}
      </div>
      <div className="question-text">{handoff.message}</div>
      {pending && (
        <div className="card-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() =>
              open({
                instanceId: activeId,
                sessionId,
                handoffId: handoff.id,
                message: handoff.message,
                expiresAt: handoff.expiresAt,
              })
            }
          >
            <Icon name="globe" size={15} />
            <span>{t("chat.handoffConnect")}</span>
          </button>
        </div>
      )}
      {statusLine && (
        <div className={`question-status is-${state}`} role="status">
          {statusLine}
        </div>
      )}
    </div>
  );
}
