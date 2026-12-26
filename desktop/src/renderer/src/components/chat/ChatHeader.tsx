import type { ReactNode } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import type { PendingActionKind } from "../../lib/attention";
import type { SessionStatus } from "../../store/chat";
import { SessionEmblem, useEmblem } from "../SessionEmblem";
import { Icon } from "../Icon";

const WAITING_KEYS: Record<PendingActionKind, MessageKey> = {
  approval: "chat.waitingApproval",
  question: "chat.waitingQuestion",
  handoff: "chat.waitingHandoff",
};

interface ChatHeaderProps {
  sessionKey?: string;
  instanceName: string;
  sessionName: string | undefined;
  status: SessionStatus;
  working: boolean;
  attention?: PendingActionKind | null;
  onOpenProfile: () => void;
  onStartCall: () => void;
  onOpenSearch: () => void;
  menu?: ReactNode;
}

export function ChatHeader({
  sessionKey,
  instanceName,
  sessionName,
  status,
  working,
  attention = null,
  onOpenProfile,
  onStartCall,
  onOpenSearch,
  menu,
}: ChatHeaderProps) {
  const { t } = useI18n();
  const emblem = useEmblem(sessionKey ?? "");

  let statusText: string | null = null;
  if (status === "offline" || status === "unpaired") statusText = t("chat.offline");
  else if (attention) statusText = t(WAITING_KEYS[attention]);
  else if (working) statusText = t("chat.thinking");
  else if (status === "loading" || status === "idle") statusText = t("chat.connecting");

  return (
    <header className="chat-header">
      <button type="button" className="chat-header-identity" title={t("profile.session")} onClick={onOpenProfile}>
        {sessionKey && <span className="header-emblem"><SessionEmblem mark={emblem} size={30} /></span>}
        <span className="chat-header-text">
          <span className="chat-header-name">{sessionName || instanceName}</span>
          {(sessionName || statusText) && (
            <span className="chat-header-status" title={statusText || instanceName}>
              {sessionName && instanceName}
              {sessionName && statusText && ", "}
              {statusText && <span className={attention && status === "ready" ? "is-waiting" : undefined}>{statusText}</span>}
            </span>
          )}
        </span>
      </button>

      <div className="chat-header-actions">
        <button
          type="button"
          className="icon-btn"
          aria-keyshortcuts="Control+f"
          aria-label={t("chat.menuSearch")}
          title={`${t("chat.menuSearch")}  Ctrl F`}
          onClick={onOpenSearch}
        >
          <Icon name="search" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t("chat.startCall")}
          title={t("chat.startCall")}
          onClick={onStartCall}
        >
          <Icon name="phone" />
        </button>
        {menu}
      </div>
    </header>
  );
}
