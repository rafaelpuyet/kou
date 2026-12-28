import { useEffect } from "react";
import { Icon } from "../../components/Icon";
import { Advanced } from "../../components/screens/Advanced";
import { KeyInput } from "../../components/screens/KeyInput";
import { ModelPicker } from "../../components/screens/model-fields/picker";
import { OptionRow } from "../../components/screens/OptionRow";
import { ProviderLogo } from "../../components/ProviderLogo";
import { PAY_PER_USE_PROVIDER } from "../../components/screens/helpers";
import { HOSTED_BASE_URLS } from "./types";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingManualStep({ state }: { state: OnboardingController }) {
  const { busy, changeManualProvider, error, fetchManualModels, goBack, isCustomProvider, keyOptional, lookingModels, manualApiKey, manualBaseUrl, manualFound, manualModel, manualModelsError, manualName, manualProvider, manualTest, notice, pasteApiKey, probeManualModel, probing, saveManual, setError, setManualApiKey, setManualBaseUrl, setManualModel, setManualModelsError, setManualName, setManualTest, setup, step, t } = state;

  useEffect(() => {
    if (step === "manual" && manualFound.length > 0) document.getElementById("onboarding-model")?.focus();
  }, [step, manualFound]);

  if (step !== "manual") return null;

  const hosted = HOSTED_BASE_URLS[manualProvider];
  const keyHint = [
    hosted && t("onboarding.providerKeyWhere", { host: new URL(hosted).host }),
    keyOptional && !manualApiKey.trim()
      ? t(isCustomProvider ? "onboarding.providerSkipHint" : "welcome.noKey")
      : t("onboarding.providerApiKeyHint"),
  ].filter(Boolean).join(" ");
  const providers = [
    { value: "oc-go", label: t("onboarding.providerOcGo"), hint: t("onboarding.providerOcGoHint") },
    { value: PAY_PER_USE_PROVIDER, label: t("onboarding.providerZen"), hint: t("onboarding.providerZenHint") },
    { value: "openai-compatible", label: t("onboarding.providerOther"), hint: t("onboarding.providerCustomHint") },
  ];

  const connection = (
    <>
      <div className="field">
        <label className="field-label" htmlFor="onboarding-provider-name">
          {t("onboarding.providerName")}
        </label>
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
      <div className="field">
        <label className="field-label" htmlFor="onboarding-base-url">
          {t("onboarding.providerBaseUrl")}
        </label>
        <input
          id="onboarding-base-url"
          className="input"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder={hosted ?? t("onboarding.providerCustomUrlPlaceholder")}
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
    </>
  );

  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm onboarding-back" onClick={goBack} disabled={busy}>
        <Icon name="arrowLeft" size={16} />
        {t("onboarding.backToStart")}
      </button>
      <div>
        <h1 className="onboarding-title" id="onboarding-manual-title" tabIndex={-1}>
          {t(setup ? "settings.addProvider" : "onboarding.providerManualTitle")}
        </h1>
        <p className="onboarding-subtitle">{t("onboarding.providerKeyMeaning")}</p>
      </div>
      <div className="onboarding-panel">
        <div
          id="onboarding-provider"
          className="option-list"
          role="radiogroup"
          aria-label={t("onboarding.providerProvider")}
        >
          {providers.map(({ value, label, hint }) => (
            <OptionRow
              key={value}
              type="radio"
              name="onboarding-provider"
              value={value}
              checked={manualProvider === value}
              disabled={busy}
              logo={<ProviderLogo provider={value} label={label} />}
              title={label}
              hint={hint}
              onChange={() => changeManualProvider(value)}
            />
          ))}
        </div>
        {isCustomProvider && connection}
        <div className="field">
          <label className="field-label" htmlFor="onboarding-api-key">
            {t("onboarding.providerApiKey")}
          </label>
          <KeyInput
            id="onboarding-api-key"
            value={manualApiKey}
            disabled={busy}
            onChange={(value) => {
              setManualApiKey(value);
              setManualTest(null);
              if (error) setError(null);
            }}
            onPaste={() => void pasteApiKey()}
            onEnter={() => void saveManual()}
          />
          <span className="field-hint">{keyHint}</span>
        </div>
        {manualFound.length > 0 && (
          <div className="field">
            <span className="field-label" id="onboarding-model-label">
              {t("onboarding.providerModel")}
            </span>
            <ModelPicker
              id="onboarding-model"
              labelledBy="onboarding-model-label"
              value={manualModel}
              options={manualFound.map((id) => ({ id, label: id, provider: "" }))}
              placeholder={t("onboarding.providerChooseModel")}
              disabled={busy}
              onChange={(next) => {
                setManualModel(next);
                setManualTest(null);
                if (error) setError(null);
              }}
            />
            <span className="field-hint" role="status">
              {t("onboarding.providerModelsFound", { count: manualFound.length })}
            </span>
          </div>
        )}
        <Advanced label={t("welcome.advanced")}>
          {!isCustomProvider && connection}
          {manualFound.length === 0 && (
            <div className="field">
              <label className="field-label" htmlFor="onboarding-model">
                {t("onboarding.providerModel")}
              </label>
              <input
                id="onboarding-model"
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("onboarding.providerCustomModelPlaceholder")}
                value={manualModel}
                disabled={busy}
                onChange={(event) => {
                  setManualModel(event.target.value);
                  setManualTest(null);
                  if (error) setError(null);
                }}
              />
            </div>
          )}
          <div className="onboarding-row-actions">
            <button
              type="button"
              className="link-btn"
              onClick={() => void fetchManualModels()}
              disabled={busy || lookingModels}
            >
              {t(lookingModels ? "onboarding.providerFetching" : "onboarding.providerFetchModels")}
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() => void probeManualModel()}
              disabled={busy || probing}
            >
              {t(probing ? "onboarding.providerTesting" : "onboarding.providerTest")}
            </button>
          </div>
          {manualModelsError && (
            <span className="error-text" role="alert">
              {manualModelsError}
            </span>
          )}
          {manualTest && (
            <span className={manualTest.ok ? "section-hint" : "error-text"} role="status">
              {manualTest.text}
            </span>
          )}
        </Advanced>
      </div>
      {error ? notice(error) : null}
      <div className="onboarding-actions">
        <button
          type="button"
          className="btn btn-primary btn-lg"
          onClick={() => void saveManual()}
          disabled={busy || lookingModels}
        >
          {busy || lookingModels ? <span className="spinner" aria-hidden="true" /> : null}
          {busy ? t("onboarding.providerSaving") : t(setup ? "settings.activateProvider" : "onboarding.providerSave")}
        </button>
      </div>
    </>
  );
}
