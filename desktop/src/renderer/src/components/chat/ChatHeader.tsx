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
  searchOpen?: boolean;
  status: SessionStatus;
  working: boolean;
  attention?: PendingActionKind | null;
  onOpenProfile: () => void;
  onStartCall: () => void;
  onOpenSearch: () => void;
}

export function ChatHeader({
  sessionKey,
  instanceName,
  sessionName,
  searchOpen,
  status,
  working,
  attention = null,
  onOpenProfile,
  onStartCall,
  onOpenSearch,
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
              {sessionName && statusText && " · "}
              {statusText && <span className={attention && status === "ready" ? "is-waiting" : undefined}>{statusText}</span>}
            </span>
          )}
        </span>
        <Icon name="chevronDown" size={16} />
      </button>

      <div className="chat-header-actions">
        <button
          type="button"
          className="icon-btn"
          aria-pressed={searchOpen}
          aria-keyshortcuts="Control+f"
          aria-label={t("chat.menuSearch")}
          title={`${t("chat.menuSearch")}  Ctrl F`}
          onClick={onOpenSearch}
        >
          <Icon name="search" size={19} />
        </button>
        <button
          type="button"
          className="icon-btn chat-call"
          aria-label={t("chat.startCall")}
          title={t("chat.startCall")}
          onClick={onStartCall}
        >
          <Icon name="phone" size={18} />
          <span>{t("chat.callAction")}</span>
        </button>
      </div>
    </header>
  );
}
