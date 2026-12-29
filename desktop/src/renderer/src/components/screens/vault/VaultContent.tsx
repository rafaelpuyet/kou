import type { VaultStatus } from "../../../api/models";
import { formatCountdown } from "../../../lib/format";
import { Icon } from "../../Icon";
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
    cvv,
    domain,
    error,
    expiry,
    identifier,
    lock,
    lockedOut,
    lockoutEnd,
    newPin,
    newPinConfirm,
    now,
    number,
    password,
    pin,
    pinConfirm,
    removeCredential,
    setChangeOpen,
    setCredMode,
    setCurrentPin,
    setCvv,
    setDomain,
    setError,
    setExpiry,
    setIdentifier,
    setNewPin,
    setNewPinConfirm,
    setNumber,
    setPassword,
    setPin,
    setPinConfirm,
    setTitle,
    setUnlockPin,
    status,
    t,
    title,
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
      ) : !status.unlocked ? (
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
                  <li key={credential.id} className="vault-row">
                    <Icon name={credential.type === "card" ? "card" : "globe"} size={20} />
                    <span className="settings-switch-text">
                      <span className="settings-switch-label">{credential.title}</span>
                      <span className="settings-switch-hint">
                      {credential.type === "card"
                        ? t("settings.vaultTypeCard")
                        : t("settings.vaultTypeLogin")}
                    </span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={disabled}
                      onClick={() => void removeCredential(credential.id)}
                    >
                      {t("common.delete")}
                    </button>
                  </li>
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
            {credMode !== null ? (
              <form
                className="vault-form vault-panel"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addCredential();
                }}
              >
                <div className="field">
                  <label className="field-label" htmlFor="vault-cred-title">
                    {t("settings.vaultTitle")}
                  </label>
                  <input
                    id="vault-cred-title"
                    className="input"
                    autoComplete="off"
                    spellCheck={false}
                    value={title}
                    disabled={disabled}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </div>
                {credMode === "login" ? (
                  <>
                    <div className="field">
                      <label className="field-label" htmlFor="vault-cred-identifier">
                        {t("settings.vaultIdentifier")}
                      </label>
                      <input
                        id="vault-cred-identifier"
                        className="input"
                        autoComplete="off"
                        spellCheck={false}
                        value={identifier}
                        disabled={disabled}
                        onChange={(event) => setIdentifier(event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="vault-cred-password">
                        {t("settings.vaultPassword")}
                      </label>
                      <input
                        id="vault-cred-password"
                        className="input"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={password}
                        disabled={disabled}
                        onChange={(event) => setPassword(event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="vault-cred-domain">
                        {t("settings.vaultDomain")}
                      </label>
                      <input
                        id="vault-cred-domain"
                        className="input"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t("vault.domainPlaceholder")}
                        value={domain}
                        disabled={disabled}
                        onChange={(event) => setDomain(event.target.value)}
                      />
                      <span className="field-hint">{t("settings.vaultDomainHint")}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="field">
                      <label className="field-label" htmlFor="vault-cred-number">
                        {t("settings.vaultNumber")}
                      </label>
                      <input
                        id="vault-cred-number"
                        className="input"
                        inputMode="numeric"
                        autoComplete="off"
                        spellCheck={false}
                        value={number}
                        disabled={disabled}
                        onChange={(event) => setNumber(event.target.value)}
                      />
                    </div>
                    <div className="vault-pin-row">
                      <div className="field">
                        <label className="field-label" htmlFor="vault-cred-expiry">
                          {t("settings.vaultExpiry")}
                        </label>
                        <input
                          id="vault-cred-expiry"
                          className="input"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder={t("vault.expiryPlaceholder")}
                          value={expiry}
                          disabled={disabled}
                          onChange={(event) => setExpiry(event.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="vault-cred-cvv">
                          {t("settings.vaultCvv")}
                        </label>
                        <input
                          id="vault-cred-cvv"
                          className="input"
                          type="password"
                          inputMode="numeric"
                          maxLength={4}
                          autoComplete="off"
                          spellCheck={false}
                          value={cvv}
                          disabled={disabled}
                          onChange={(event) => setCvv(event.target.value.replace(/\D/g, ""))}
                        />
                      </div>
                    </div>
                  </>
                )}
                <div className="settings-save">
                  <button
                    type="button"
                    className="btn btn-soft"
                    disabled={disabled}
                    onClick={() => {
                      setCredMode(null);
                      setError(null);
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={disabled}>
                    {t("common.save")}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
          <h3 className="settings-heading">PIN</h3>
          <div className="vault-actions">
            <button
              type="button"
              className="btn btn-soft"
              disabled={disabled}
              onClick={() => void lock()}
            >
              {t("settings.vaultLock")}
            </button>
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
