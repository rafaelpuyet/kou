import { useEffect } from "react";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";

/** The way back to the chat, also with Escape unless something open needs that key. */
export function ProfileBar() {
  const { t } = useI18n();
  const setView = useAppStore((state) => state.setView);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (event.target instanceof Element && event.target.closest("input, textarea, select"))) return;
      if (document.querySelector('[role="menu"], [aria-modal="true"], dialog[open], .call-page')) return;
      setView("chat");
    };
    // Capture: whatever Escape closes must still be open when this looks for it.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [setView]);
  return (
    <div className="profile-bar">
      <button type="button" className="btn btn-ghost" aria-keyshortcuts="Escape" onClick={() => setView("chat")}>
        <Icon name="arrowLeft" size={20} />
        {t("common.back")}
      </button>
    </div>
  );
}
