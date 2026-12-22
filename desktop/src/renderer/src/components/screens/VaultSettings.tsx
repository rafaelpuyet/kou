import { VaultContent } from "./vault/VaultContent";
import { useVaultSettings } from "./vault/useVaultSettings";

export function VaultSettings() {
  const settings = useVaultSettings();
  const {
    loadFailed,
    setReloadKey,
    status,
    t,
    unavailable,
  } = settings;

  if (status === undefined && !unavailable && !loadFailed) {
    return (
      <div className="settings-loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }
  if (loadFailed) {
    return (
      <div className="notice-error" role="alert">
        <span>{t("settings.vaultLoadFailed")}</span>
        <button type="button" className="link-btn" onClick={() => setReloadKey((value) => value + 1)}>
          {t("common.retry")}
        </button>
      </div>
    );
  }
  if (status === null || status === undefined) {
    return <p className="empty-note">{t("settings.vaultUnavailable")}</p>;
  }

  return <VaultContent {...settings} status={status} />;
}
