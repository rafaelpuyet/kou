import type { useSidebar } from "./useSidebar";
import { Icon } from "../../Icon";
import { useNow } from "../../screens/useNow";

const DAY_MS = 86_400_000;

export function DeletedSessions({ instanceId, ...props }: ReturnType<typeof useSidebar> & { instanceId: string }) {
  const { openPurge, restoreDeleted, restoring, t } = props;
  const deleted = props.deleted[instanceId];
  const now = useNow(60_000);
  if (!deleted?.length) return null;
  return (
    <details className="sidebar-deleted">
      <summary>
        <Icon name="chevronRight" size={14} />
        {t("sessions.deletedTitle", { count: deleted.length })}
      </summary>
      <ul>
        {deleted.map((session) => {
          const days = Math.max(1, Math.ceil((session.purgeAt - now) / DAY_MS));
          return (
            <li key={session.id}>
              <span className="sidebar-session-name">{session.name}</span>
              <span className="sidebar-deleted-days">
                {days === 1 ? t("sessions.deletedLastDay") : t("sessions.deletedDays", { days })}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={t("sessions.restoreNamed", { name: session.name })}
                disabled={restoring !== null}
                onClick={() => void restoreDeleted(instanceId, session.id)}
              >
                {t("sessions.restore")}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={t("sessions.purgeNamed", { name: session.name })}
                disabled={restoring !== null}
                onClick={() => openPurge(instanceId, session)}
              >
                {t("sessions.purge")}
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
