import { Icon } from "../../components/Icon";
import { ProviderLogo } from "../../components/ProviderLogo";
import { normalizeHttpUrl, providerLabel, providerName, providerService } from "../../components/screens/helpers";
import { useAppStore } from "../../store/app";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingEntrySteps({ state }: { state: OnboardingController }) {
  const { activate, address, busy, codeInput, confirmRemove, connectRemote, error, goBack, inDialog, localPhase, looking, notice, openManual, pasteCode, providerRow, ready, removeProvider, runSync, selected, setAddress, setCodeInput, setConfirmRemove, setError, setStep, setup, startLocal, step, t, unavailable } = state;
  const linkAddress = useAppStore((app) => app.linkAddress);
  return (
    <>
          {step === "remote" ? (
            <>
              {!inDialog && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm onboarding-back"
                  onClick={goBack}
                  disabled={busy}
                >
                  <Icon name="arrowLeft" size={16} />
                  {t("onboarding.backToStart")}
                </button>
              )}
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t(linkAddress ? "sidebar.contextReconnect" : "onboarding.remoteTitlePage")}
                </h1>
                <p className="onboarding-subtitle">{t("welcome.remoteHelp")}</p>
              </div>
              <div className="onboarding-panel">
                <div className="field">
                  <label className="field-label" htmlFor="onboarding-address">
                    {t("onboarding.address")}
                  </label>
                  <input
                    id="onboarding-address"
                    className="input"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("onboarding.addressPlaceholder")}
                    value={address}
                    disabled={busy}
                    onChange={(event) => {
                      setAddress(event.target.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void connectRemote();
                    }}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="onboarding-code">
                    {t("onboarding.code")}
                  </label>
                  <div className="input-row">
                    <input
                      id="onboarding-code"
                      className="input onboarding-code-input"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t("onboarding.codePlaceholder")}
                      value={codeInput}
                      disabled={busy}
                      onChange={(event) => {
                        setCodeInput(event.target.value.toUpperCase());
                        if (error) setError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void connectRemote();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-soft btn-sm"
                      onClick={() => void pasteCode()}
                      disabled={busy}
                    >
                      {t("onboarding.paste")}
                    </button>
                  </div>
                </div>
              </div>
              {error ? notice(error) : null}
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => void connectRemote()}
                  disabled={busy}
                >
                  {busy ? <span className="spinner" aria-hidden="true" /> : null}
                  {busy ? t("onboarding.connecting") : t("onboarding.connect")}
                </button>
              </div>
            </>
          ) : null}

          {step === "local" ? (
            <>
              <h1 className="onboarding-title" tabIndex={-1}>
                {t("onboarding.localTitle")}
              </h1>
              {error ? (
                <>
                  {notice(error)}
                  <div className="onboarding-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-lg"
                      onClick={() => void startLocal()}
                    >
                      {t("onboarding.retry")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        setError(null);
                        setStep("remote");
                      }}
                    >
                      {t("onboarding.useRemoteInstead")}
                    </button>
                  </div>
                </>
              ) : (
                <div className="onboarding-progress" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>
                    {localPhase === "starting"
                      ? t("onboarding.localStarting")
                      : localPhase === "waitingCode"
                        ? t("onboarding.localWaitingCode")
                        : t("onboarding.localPairing")}
                  </span>
                </div>
              )}
            </>
          ) : null}

          {step === "providers" ? (
            <>
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t(setup ? "settings.manageProviders" : "onboarding.providerTitle")}
                </h1>
                {setup && (
                  <>
                    <p className="onboarding-subtitle">{t("settings.providerHint")}</p>
                    <div className="provider-saved">
                      {[
                        ...(setup.current.provider.trim() !== ""
                          ? [{ ...setup.current, slot: -1 }]
                          : []),
                        ...setup.saved,
                      ].map((item) => {
                        const base = item.baseUrl ? normalizeHttpUrl(item.baseUrl) : null;
                        const detail = [
                          item.name?.trim() ? providerName(item.provider) : "",
                          (providerService(item.provider) ? item.model.replace(`${item.provider}/`, "") : item.model) || t("settings.providerNoModel"),
                          base ? new URL(base).host : "",
                        ].filter(Boolean);
                        const key = String(item.slot);
                        const confirming = confirmRemove === key;
                        return (
                          <div key={item.slot} className="provider-row">
                            <button type="button" className="provider-activate" disabled={busy || item.slot < 0}
                              aria-current={item.slot < 0 ? "true" : undefined}
                              onClick={() => void activate(item.slot)}>
                              <ProviderLogo provider={item.provider} size={24} />
                              <span className="provider-summary">
                                <strong>{providerLabel(item)}</strong>
                                <small>{detail.join(" · ")}</small>
                              </span>
                              {item.slot >= 0 ? t("settings.useProvider") : <Icon name="check" size={17} />}
                            </button>
                            <button
                              type="button"
                              className={`provider-remove${confirming ? " is-confirming" : ""}`}
                              disabled={busy}
                              aria-label={
                                confirming
                                  ? t("settings.confirmRemove")
                                  : t("settings.removeProvider")
                              }
                              onClick={() => {
                                if (confirming) void removeProvider(item);
                                else setConfirmRemove(key);
                              }}
                            >
                              {confirming ? t("settings.confirmRemove") : <Icon name="trash" size={16} />}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                    <h2 className="section-title">{t("settings.addProvider")}</h2>
                  </>
                )}
                {ready.length > 0 && <p className="onboarding-subtitle">{t("welcome.choose")}</p>}
              </div>
              {looking ? (
                <div className="onboarding-progress" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : (
                <div className="provider-grid">
                  {error ? (
                    notice(error)
                  ) : (
                    <>
                      {ready.length > 0 ? (
                        ready.map(providerRow)
                      ) : (
                        <p className="section-hint">{t("onboarding.providerNoneDetected")}</p>
                      )}
                      {unavailable.length > 0 && (
                        <details className="advanced welcome-unavailable">
                          <summary>
                            <Icon name="chevronRight" size={16} />
                            {t("welcome.unavailable", { count: unavailable.length })}
                          </summary>
                          {unavailable.map(providerRow)}
                        </details>
                      )}
                    </>
                  )}
                </div>
              )}
              <div className="onboarding-actions">
                {ready.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    onClick={() => void runSync()}
                    disabled={busy || looking || selected.size === 0}
                  >
                    {t("onboarding.providerContinue")}
                  </button>
                )}
                <button
                  type="button"
                  className={ready.length > 0 ? "btn btn-ghost" : "btn btn-primary btn-lg"}
                  onClick={() => openManual(true, "providers")}
                  disabled={busy}
                >
                  {t(setup ? "onboarding.providerManual" : "onboarding.providerSkip")}
                </button>
              </div>
            </>
          ) : null}
    </>
  );
}
