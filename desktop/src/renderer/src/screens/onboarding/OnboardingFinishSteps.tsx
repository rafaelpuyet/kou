import { Icon } from "../../components/Icon";
import { OptionRow } from "../../components/screens/OptionRow";
import type { OnboardingController } from "./OnboardingScreen";

const PURPOSES = ["personal", "work", "unsure"] as const;

export function OnboardingFinishSteps({ state }: { state: OnboardingController }) {
  const { busy, error, goBack, notice, profileName, remote, sessionName, setError, setProfileName, setSessionName, step, submitSessionName, t } = state;
  return (
    <>
          {step === "session" ? (
            <>
              {!remote ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm onboarding-back"
                  onClick={goBack}
                  disabled={busy}
                >
                  <Icon name="arrowLeft" size={16} />
                  {t("onboarding.backToStart")}
                </button>
              ) : null}
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t(remote ? "onboarding.sessionTitle" : "welcome.purpose")}
                </h1>
                {!remote && <p className="onboarding-subtitle">{t("welcome.purposeHint")}</p>}
              </div>
              {!remote && (
                <div className="option-list" role="radiogroup" aria-label={t("welcome.purpose")}>
                  {PURPOSES.map((purpose) => {
                    const name = t(`welcome.${purpose}Session`);
                    return (
                      <OptionRow
                        key={purpose}
                        type="radio"
                        name="onboarding-purpose"
                        checked={sessionName === name}
                        disabled={busy}
                        title={t(`welcome.${purpose}`)}
                        hint={t(`welcome.${purpose}Hint`)}
                        onChange={() => {
                          setSessionName(name);
                          setError(null);
                        }}
                      />
                    );
                  })}
                </div>
              )}
              <div className="onboarding-panel">
                <div className="field">
                  <label className="field-label" htmlFor="onboarding-profile-name">
                    {t("profile.namePlaceholder")}
                  </label>
                  <input
                    id="onboarding-profile-name"
                    className="input"
                    type="text"
                    autoComplete="off"
                    maxLength={60}
                    placeholder="Kou"
                    value={profileName}
                    disabled={busy}
                    onChange={(event) => {
                      setProfileName(event.target.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void submitSessionName();
                    }}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="onboarding-session-name">
                    {t("onboarding.sessionLabel")}
                  </label>
                  <input
                    id="onboarding-session-name"
                    className="input"
                    type="text"
                    autoComplete="off"
                    maxLength={60}
                    placeholder={t("onboarding.sessionPlaceholder")}
                    value={sessionName}
                    disabled={busy}
                    onChange={(event) => {
                      setSessionName(event.target.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void submitSessionName();
                    }}
                  />
                </div>
              </div>
              {error ? notice(error) : null}
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => void submitSessionName()}
                  disabled={busy}
                >
                  {busy ? <span className="spinner" aria-hidden="true" /> : null}
                  {t("onboarding.sessionSave")}
                </button>
              </div>
            </>
          ) : null}
    </>
  );
}
