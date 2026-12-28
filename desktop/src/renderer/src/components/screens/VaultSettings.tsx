import { VaultContent } from "./vault/VaultContent";
import { useVaultSettings } from "./vault/useVaultSettings";
import { ErrorState } from "../ErrorState";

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
      <ErrorState title={t("settings.vaultLoadFailed")} cause={loadFailed} onRetry={() => setReloadKey((value) => value + 1)} />
    );
  }
  if (status === null || status === undefined) {
    return <p className="empty-note">{t("settings.vaultUnavailable")}</p>;
  }

  return <VaultContent {...settings} status={status} />;
}
