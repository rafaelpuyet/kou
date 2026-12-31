import { Icon } from "../../components/Icon";
import { AccountList } from "../../components/screens/AccountList";
import { planProblem } from "../../components/screens/providers/plans";
import { accountReady } from "../../lib/accounts";
import { useAppStore } from "../../store/app";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingEntrySteps({ state }: { state: OnboardingController }) {
  const { address, busy, codeInput, connectRemote, error, goBack, inDialog, localPhase, looking, notice, openManual, pasteCode, plans, reports, runSync, selected, selectedPlans, setAddress, setCodeInput, setError, setStep, startLocal, step, t, togglePlan, toggleReport } = state;
  const ready = (reports ?? []).some(accountReady) || plans.some((plan) => planProblem(plan, t) === null);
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
                  <div className="key-input">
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
                      className="link-btn"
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
                  {t("onboarding.providerTitle")}
                </h1>
                {ready && <p className="onboarding-subtitle">{t("welcome.choose")}</p>}
              </div>
              {looking ? (
                <div className="onboarding-progress" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : (
                <>
                  {error ? notice(error) : (
                    <AccountList
                      reports={reports ?? []}
                      plans={plans}
                      selected={selected}
                      selectedPlans={selectedPlans}
                      disabled={busy}
                      onToggle={toggleReport}
                      onTogglePlan={togglePlan}
                    />
                  )}
                </>
              )}
              <div className="onboarding-actions">
                {ready && (
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    onClick={() => void runSync()}
                    disabled={busy || looking || selected.size + selectedPlans.size === 0}
                  >
                    {t("onboarding.providerContinue")}
                  </button>
                )}
                <button
                  type="button"
                  className={ready ? "btn btn-ghost" : "btn btn-primary btn-lg"}
                  onClick={() => openManual(true, "providers")}
                  disabled={busy}
                >
                  {t("onboarding.providerSkip")}
                </button>
              </div>
            </>
          ) : null}
    </>
  );
}
