import type { Session } from "../../api/models";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";
import { Icon } from "../Icon";
import { PopMenu } from "../PopMenu";
import { openSessionDialog } from "../sidebar/parts/session-dialog";

/** What can be done with the open session, from the chat header. */
export function SessionMenu({ instanceId, session, only }: { instanceId: string; session: Session; only: boolean }) {
  const { t } = useI18n();
  const setView = useAppStore((state) => state.setView);
  return (
    <PopMenu label={t("sidebar.sessionOptions")} trigger={<Icon name="more" />}>
      <button type="button" role="menuitem" className="menu-item" onClick={() => setView("session")}>
        <Icon name="image" />
        {t("profile.session")}
      </button>
      <button type="button" role="menuitem" className="menu-item" onClick={() => setView("chat-tasks")}>
        <Icon name="task" />
        {t("chat.menuTasks")}
      </button>
      <button type="button" role="menuitem" className="menu-item" onClick={() => setView("routines")}>
        <Icon name="clock" />
        {t("chat.menuRoutines")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        onClick={() => openSessionDialog({ kind: "rename", instanceId, session })}
      >
        <Icon name="edit" />
        {t("sessions.rename")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="menu-item danger"
        disabled={only}
        title={only ? t("sessions.lastHint") : undefined}
        onClick={() => openSessionDialog({ kind: "delete", instanceId, session })}
      >
        <Icon name="trash" />
        {t("sessions.deleteTitle")}
      </button>
    </PopMenu>
  );
}
