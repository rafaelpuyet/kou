import { useI18n } from "../../../i18n";

/** The only notice of a row: what waits for the person hides the count, which is still read aloud. */
export function SidebarMark({ unread, attention }: { unread: number; attention: number }) {
  const { t } = useI18n();
  if (unread <= 0 && attention <= 0) return null;
  const count = unread > 99 ? "99+" : String(unread);
  const label = [attention > 0 && t("action.needed"), unread > 0 && t("sidebar.unread", { count })].filter(Boolean).join(", ");
  return (
    <span className={`badge sidebar-unread${attention > 0 ? " is-attention" : ""}`} role="img" title={label} aria-label={label}>
      {attention > 0 ? "!" : count}
    </span>
  );
}
