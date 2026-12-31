import { useCallback, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { sendPrompt } from "../../session/manager";
import type { ViewItem } from "../../store/chat";
import { WidgetFrame } from "./WidgetFrame";

export function ViewCard({
  item,
  activeId,
  sessionId,
}: {
  item: ViewItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const title = item.view.title || t("chat.viewCardTitle");
  const [sent, setSent] = useState(false);
  const busy = useRef(false);
  const [sendError, setSendError] = useState(false);

  const handlePrompt = useCallback(
    (prompt: string) => {
      if (busy.current) return;
      if (!activeId || !sessionId) {
        setSendError(true);
        return;
      }
      busy.current = true;
      setSendError(false);
      setSent(true);
      void sendPrompt(activeId, sessionId, prompt).catch(() => {
        busy.current = false;
        setSendError(true);
        setSent(false);
      });
    },
    [activeId, sessionId],
  );

  // Older widgets have no surface of their own.
  const own = item.view.code.startsWith("<!--own-card-->");
  return (
    <div className={`view-card-shell bubble-arrival${own ? "" : " chat-card"}`}>
      {!own && (
        <div className="view-card-head">
          <span className="view-card-title">{title}</span>
        </div>
      )}
      <WidgetFrame
        code={item.view.code}
        format={item.view.format || "html"}
        title={title}
        disabled={sent}
        onPrompt={handlePrompt}
        onError={() => setSendError(true)}
      />
      {sendError && (
        <div className="view-card-error" role="status">
          {t("chat.viewCardSendError")}
        </div>
      )}
    </div>
  );
}
