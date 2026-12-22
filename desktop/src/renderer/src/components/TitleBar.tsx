import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { getBridge, subscribeMainEvents } from "../lib/bridge";
import { KouAvatar, KouWordmark } from "./KouAvatar";

export function TitleBar() {
  const { t } = useI18n();
  const [maximized, setMaximized] = useState(false);
  const bridge = getBridge();

  useEffect(() => {
    if (!bridge?.window) return;
    let alive = true;
    void bridge.window
      .isMaximized()
      .then((value) => {
        if (alive) setMaximized(value);
      })
      .catch(() => undefined);
    const stop = subscribeMainEvents((event) => {
      if (event.type === "window-state") setMaximized(event.maximized);
    });
    return () => {
      alive = false;
      stop();
    };
  }, [bridge]);

  const maximizeLabel = t(maximized ? "window.restore" : "window.maximize");

  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <KouAvatar identity="kou" size={20} />
        <KouWordmark size={15} />
      </div>
      <div className="titlebar-controls">
        <button
          type="button"
          className="titlebar-button"
          aria-label={t("window.minimize")}
          title={t("window.minimize")}
          onClick={() => void bridge?.window?.minimize()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 6.5h8" />
          </svg>
        </button>
        <button
          type="button"
          className="titlebar-button"
          aria-label={maximizeLabel}
          title={maximizeLabel}
          onClick={() => void bridge?.window?.toggleMaximize()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            {maximized ? (
              <>
                <path d="M4 2.5h5.5V8" />
                <rect x="2.5" y="4" width="5.5" height="5.5" rx=".6" />
              </>
            ) : (
              <rect x="2.5" y="2.5" width="7" height="7" rx=".6" />
            )}
          </svg>
        </button>
        <button
          type="button"
          className="titlebar-button is-close"
          aria-label={t("window.close")}
          title={t("window.close")}
          onClick={() => void bridge?.window?.close()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.8 2.8l6.4 6.4M9.2 2.8l-6.4 6.4" />
          </svg>
        </button>
      </div>
    </header>
  );
}
