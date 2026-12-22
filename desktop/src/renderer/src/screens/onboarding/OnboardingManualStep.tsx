import { Icon } from "../../components/Icon";
import { ProviderLogo } from "../../components/ProviderLogo";
import { DEFAULT_HOST_CONFIG } from "./types";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingManualStep({ state }: { state: OnboardingController }) {
  const { busy, canSummarizeManual, changeManualProvider, changeOptions, error, expanded, fetchManualModels, goBack, isCustomProvider, keyOptional, lookingModels, manualApiKey, manualBaseUrl, manualFound, manualModel, manualModelsError, manualName, manualProvider, manualTest, modelSummary, notice, pasteApiKey, probeManualModel, probing, saveManual, setError, setManualApiKey, setManualBaseUrl, setManualModel, setManualModelsError, setManualName, setManualTest, setup, step, t } = state;
  return (
    <>
          {step === "manual" ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm onboarding-back"
                onClick={goBack}
                disabled={busy}
              >
                <Icon name="arrowLeft" size={16} />
                {t("onboarding.backToStart")}
              </button>
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t(setup ? "settings.addProvider" : "welcome.modelSetup")}
                </h1>
              </div>
              <div className="onboarding-panel">
                <div id="onboarding-provider">
                  {!expanded && canSummarizeManual ? (
                    modelSummary(manualModel, manualProvider)
                  ) : (
                    <div className="welcome-options">
                      <fieldset className="field provider-choice">
                        <legend className="field-label field-label-icon">
                          {t("onboarding.providerProvider")}
                        </legend>
                        <div
                          className="provider-choice-grid"
                          role="radiogroup"
                          aria-label={t("onboarding.providerProvider")}
                        >
                          {(
                            [
                              {
                                value: "oc-go",
                                label: t("onboarding.providerOcGo"),
                                hint: t("onboarding.providerOcGoHint"),
                              },
                              {
                                value: "openai-compatible",
                                label: t("onboarding.providerOpenAiCompatible"),
                                hint: t("onboarding.providerCustomHint"),
                              },
                            ] as const
                          ).map((option) => {
                            const active = manualProvider === option.value;
                            return (
                              <label
                                key={option.value}
                                className={`provider-choice-card${active ? " is-selected" : ""}`}
                              >
                                <input
                                  type="radio"
                                  name="onboarding-provider"
                                  value={option.value}
                                  className="sr-only"
                                  checked={active}
                                  disabled={busy}
                                  onChange={() => changeManualProvider(option.value)}
                                />
                                <ProviderLogo
                                  provider={option.value}
                                  label={option.label}
                                  size={30}
                                  className="provider-choice-icon"
                                />
                                <span className="provider-choice-body">
                                  <span className="provider-choice-name">{option.label}</span>
                                  <span className="provider-choice-hint">{option.hint}</span>
                                </span>
                                <span className="provider-choice-tick" aria-hidden="true">
                                  {active ? <Icon name="check" size={12} /> : null}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>
                      <div className="field">
                        <label
                          className="field-label field-label-icon"
                          htmlFor="onboarding-provider-name"
                        >
                          {t("onboarding.providerName")}
                        </label>
                        <div className="provider-input">
                          <input
                            id="onboarding-provider-name"
                            className="input"
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={t("onboarding.providerNamePlaceholder")}
                            value={manualName}
                            disabled={busy}
                            onChange={(event) => {
                              setManualName(event.target.value);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label
                          className="field-label field-label-icon"
                          htmlFor="onboarding-base-url"
                        >
                          {t("onboarding.providerBaseUrl")}
                        </label>
                        <div className="provider-input">
                          <input
                            id="onboarding-base-url"
                            className="input"
                            type="url"
                            inputMode="url"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              isCustomProvider
                                ? t("onboarding.providerCustomUrlPlaceholder")
                                : DEFAULT_HOST_CONFIG.baseUrl
                            }
                            value={manualBaseUrl}
                            disabled={busy}
                            onChange={(event) => {
                              setManualBaseUrl(event.target.value);
                              setManualTest(null);
                              setManualModelsError(null);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                      </div>
                      <details className="provider-model-options" open={!setup || undefined}>
                        <summary>{t("onboarding.providerModelOptionalHint")}</summary>
                        <div className="field">
                        <label className="field-label field-label-icon" htmlFor="onboarding-model">
                          {t("onboarding.providerModel")}
                        </label>
                        <div className="provider-input">
                          <input
                            id="onboarding-model"
                            className="input"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              isCustomProvider
                                ? t("onboarding.providerCustomModelPlaceholder")
                                : DEFAULT_HOST_CONFIG.model
                            }
                            value={manualModel}
                            disabled={busy}
                            onChange={(event) => {
                              setManualModel(event.target.value);
                              setManualTest(null);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                        {isCustomProvider ? (
                          <>
                            <div className="onboarding-row-actions">
                              <button
                                type="button"
                                className="btn btn-soft btn-sm"
                                onClick={() => void fetchManualModels()}
                                disabled={busy || lookingModels}
                              >
                                {lookingModels
                                  ? t("onboarding.providerFetching")
                                  : t("onboarding.providerFetchModels")}
                              </button>
                              <button
                                type="button"
                                className="btn btn-soft btn-sm"
                                onClick={() => void probeManualModel()}
                                disabled={busy || probing}
                              >
                                {probing
                                  ? t("onboarding.providerTesting")
                                  : t("onboarding.providerTest")}
                              </button>
                            </div>
                            {manualFound.length > 0 ? (
                              <div className="model-chips">
                                {manualFound.map((model) => (
                                  <button
                                    key={model}
                                    type="button"
                                    className={`model-chip${manualModel.trim() === model ? " is-selected" : ""}`}
                                    onClick={() => {
                                      setManualModel(model);
                                      setManualTest(null);
                                    }}
                                    disabled={busy}
                                  >
                                    {model}
                                  </button>
                                ))}
                              </div>
                            ) : null}
                            {manualModelsError ? (
                              <span className="error-text" role="alert">
                                {manualModelsError}
                              </span>
                            ) : null}
                            {manualTest ? (
                              <span
                                className={`test-result ${manualTest.ok ? "is-ok" : "is-fail"}`}
                                role="status"
                              >
                                {manualTest.text}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                      </details>
                      {canSummarizeManual && !setup && changeOptions(t("welcome.change"))}
                    </div>
                  )}
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="onboarding-api-key">
                    {t("onboarding.providerApiKey")}
                  </label>
                  <div className="input-row">
                    <div className="provider-input">
                      <input
                        id="onboarding-api-key"
                        className="input"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={manualApiKey}
                        disabled={busy}
                        onChange={(event) => {
                          setManualApiKey(event.target.value);
                          setManualTest(null);
                          if (error) setError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void saveManual();
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-soft btn-sm"
                      onClick={() => void pasteApiKey()}
                      disabled={busy}
                    >
                      {t("onboarding.paste")}
                    </button>
                  </div>
                  <span className="field-hint">
                    {keyOptional && !manualApiKey.trim()
                      ? t(isCustomProvider ? "onboarding.providerSkipHint" : "welcome.noKey")
                      : t("onboarding.providerApiKeyHint")}
                  </span>
                </div>
              </div>
              {error ? notice(error) : null}
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => void saveManual()}
                  disabled={busy}
                >
                  {busy ? <span className="spinner" aria-hidden="true" /> : null}
                  {busy ? t("onboarding.providerSaving") : t(setup ? "settings.activateProvider" : "onboarding.providerSave")}
                </button>
              </div>
            </>
          ) : null}
    </>
  );
}
