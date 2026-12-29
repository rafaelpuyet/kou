import type { VaultStatus } from "../../../api/models";
import { formatCountdown } from "../../../lib/format";
import { CredentialForm } from "./CredentialForm";
import { CredentialRow } from "./CredentialRow";
import { PinInput } from "./PinInput";
import type { useVaultSettings } from "./useVaultSettings";

export function VaultContent(props: ReturnType<typeof useVaultSettings> & { status: VaultStatus }) {
  const {
    addCredential,
    busy,
    changeOpen,
    changePin,
    createPin,
    credMode,
    credentials,
    currentPin,
    editCredential,
    error,
    loadIcon,
    lockedOut,
    lockoutEnd,
    newPin,
    newPinConfirm,
    now,
    open,
    panel,
    pin,
    pinConfirm,
    removeCredential,
    saveAuto,
    setChangeOpen,
    setCredMode,
    setCurrentPin,
    setError,
    setNewPin,
    setNewPinConfirm,
    setPanel,
    setPin,
    setPinConfirm,
    setUnlockPin,
    status,
    t,
    unlock,
    unlockPin,
  } = props;

  const disabled = busy !== null;

  return (
    <div className="vault-settings">
      <p className="section-hint">{t("settings.vaultIntro")}</p>
      {lockedOut && lockoutEnd !== null ? (
        <p className="error-text" role="alert">
          {t("vault.lockedOut", { time: formatCountdown(lockoutEnd - now) })}
        </p>
      ) : error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}

      {!status.hasPin ? (
        <>
          <p className="vault-warning">
            {status.legacy ? t("settings.vaultLegacy") : t("settings.vaultNoPin")}
          </p>
          {!lockedOut ? (
            <form
              className="vault-form"
              onSubmit={(event) => {
                event.preventDefault();
                void createPin();
              }}
            >
              <div className="vault-pin-row">
                <PinInput
                  id="vault-pin"
                  label={t("settings.vaultPin")}
                  value={pin}
                  disabled={disabled}
                  onChange={setPin}
                />
                <PinInput
                  id="vault-pin-confirm"
                  label={t("settings.vaultPinConfirm")}
                  value={pinConfirm}
                  disabled={disabled}
                  onChange={setPinConfirm}
                />
              </div>
              <div className="settings-save">
                <button type="submit" className="btn btn-primary" disabled={disabled}>
                  {t("settings.vaultCreatePin")}
                </button>
              </div>
            </form>
          ) : null}
        </>
      ) : !open ? (
        <>
          <p className="section-hint">{t("settings.vaultLocked")}</p>
          {!lockedOut ? (
            <form
              className="vault-form"
              onSubmit={(event) => {
                event.preventDefault();
                void unlock();
              }}
            >
              <PinInput
                id="vault-unlock-pin"
                label={t("settings.vaultPin")}
                value={unlockPin}
                disabled={disabled}
                onChange={setUnlockPin}
              />
              <div className="settings-save">
                <button type="submit" className="btn btn-primary" disabled={disabled}>
                  {t("settings.vaultUnlock")}
                </button>
              </div>
            </form>
          ) : null}
        </>
      ) : (
        <>
          <div className="settings-subsection vault-credentials">
            <h3 className="settings-heading">{t("settings.vaultCredentials")}</h3>
            {credentials.length === 0 ? (
              <p className="empty-note">{t("settings.vaultNoCredentials")}</p>
            ) : (
              <ul className="vault-list">
                {credentials.map((credential) => (
                  <CredentialRow
                    key={credential.id}
                    credential={credential}
                    busy={disabled}
                    open={panel?.id === credential.id ? panel.open : null}
                    onOpen={(open) => {
                      setPanel(open && { id: credential.id, open });
                      setError(null);
                    }}
                    loadIcon={loadIcon}
                    onSaveAuto={(auto) => void saveAuto(credential.id, auto)}
                    onEdit={(input) => void editCredential(credential.id, input)}
                    onRemove={() => void removeCredential(credential.id)}
                  />
                ))}
              </ul>
            )}
            <div className="vault-actions">
              <button
                type="button"
                className={`btn btn-soft${credMode === "login" ? " is-active" : ""}`}
                aria-pressed={credMode === "login"}
                disabled={disabled}
                onClick={() => {
                  setCredMode((mode) => (mode === "login" ? null : "login"));
                  setError(null);
                }}
              >
                {t("settings.vaultAddLogin")}
              </button>
              <button
                type="button"
                className={`btn btn-soft${credMode === "card" ? " is-active" : ""}`}
                aria-pressed={credMode === "card"}
                disabled={disabled}
                onClick={() => {
                  setCredMode((mode) => (mode === "card" ? null : "card"));
                  setError(null);
                }}
              >
                {t("settings.vaultAddCard")}
              </button>
            </div>
            {credMode !== null && (
              <CredentialForm
                key={credMode}
                type={credMode}
                busy={disabled}
                onSave={(input) => void addCredential(input)}
                onCancel={() => {
                  setCredMode(null);
                  setError(null);
                }}
              />
            )}
          </div>
          <h3 className="settings-heading">PIN</h3>
          <div className="vault-actions">
            <button
              type="button"
              className="btn btn-soft"
              disabled={disabled}
              aria-expanded={changeOpen}
              onClick={() => {
                setChangeOpen((value) => !value);
                setError(null);
              }}
            >
              {t("settings.vaultChangePin")}
            </button>
          </div>
          {changeOpen ? (
            <form
              className="vault-form vault-panel"
              onSubmit={(event) => {
                event.preventDefault();
                void changePin();
              }}
            >
              <PinInput
                id="vault-current-pin"
                label={t("settings.vaultCurrentPin")}
                value={currentPin}
                disabled={disabled}
                onChange={setCurrentPin}
              />
              <div className="vault-pin-row">
                <PinInput
                  id="vault-new-pin"
                  label={t("settings.vaultNewPin")}
                  value={newPin}
                  disabled={disabled}
                  onChange={setNewPin}
                />
                <PinInput
                  id="vault-new-pin-confirm"
                  label={t("settings.vaultNewPinConfirm")}
                  value={newPinConfirm}
                  disabled={disabled}
                  onChange={setNewPinConfirm}
                />
              </div>
              <div className="settings-save">
                <button type="submit" className="btn btn-primary" disabled={disabled}>
                  {t("settings.vaultChangePin")}
                </button>
              </div>
            </form>
          ) : null}
        </>
      )}
    </div>
  );
}
