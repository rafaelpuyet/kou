import { Icon } from "../../components/Icon";
import { ModelPicker } from "../../components/screens/model-fields/picker";
import { ModelFields } from "../../components/screens/ModelFields";
import { modelName, providerOfModel, providerService } from "../../components/screens/helpers";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingSyncSteps({ state }: { state: OnboardingController }) {
  const { busy, canSummarizeModel, catalog, catalogError, changeOptions, error, expanded, fallback, firstRun, fallbackReasoning, goBack, loadCatalog, modelSummary, notice, openManual, primary, providers, reasoning, results, runSync, saveModels, setFallback, setFallbackReasoning, setPrimary, setReasoning, setup, sources, step, t } = state;
  return (
    <>
          {step === "sync" ? (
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
                  {t("onboarding.providerSyncTitle")}
                </h1>
                <p className="onboarding-subtitle">{t("onboarding.providerSyncSubtitle")}</p>
              </div>
              {results.length > 0 ? (
                <ul className="onboarding-results">
                  {results.map((result) => (
                    <li
                      key={result.sourceId}
                      className={`onboarding-result${result.ok ? " is-ok" : " is-fail"}`}
                    >
                      <Icon name={result.ok ? "check" : "alert"} size={16} />
                      <span className="onboarding-result-body">
                        <span className="onboarding-result-label">
                          {result.label} · {providerService(result.provider) ? t("onboarding.opencodeAccount") : result.provider}
                        </span>
                        {result.reason ? (
                          <span className="onboarding-result-reason">{result.reason}</span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {busy ? (
                <div className="onboarding-progress" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>{t("onboarding.providerSyncing")}</span>
                </div>
              ) : null}
              {!busy && error ? notice(error) : null}
              {!busy ? (
                <div className="onboarding-actions">
                  {sources.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-lg"
                      onClick={() => void loadCatalog()}
                    >
                      {t("onboarding.providerContinue")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-lg"
                      onClick={() => void runSync()}
                    >
                      {t("onboarding.retry")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => openManual(sources.length === 0, "sync")}
                  >
                    {t("onboarding.providerManual")}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}

          {step === "models" ? (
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
                <h1 className="onboarding-title" id="onboarding-models-title" tabIndex={-1}>
                  {t("onboarding.providerModelsTitle")}
                </h1>
                {setup && (expanded || !canSummarizeModel) && (
                  <p className="onboarding-subtitle">{t("onboarding.providerModelsSubtitle")}</p>
                )}
              </div>
              {busy ? (
                <div className="onboarding-progress" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : (
                <>
                  <div className="onboarding-panel">
                    {catalogError ? (
                      notice(catalogError)
                    ) : providers.length === 0 ? (
                      <p className="section-hint">{t("onboarding.providerNoProviders")}</p>
                    ) : null}
                    {catalog && canSummarizeModel && !setup ? (
                      <>
                        <ModelPicker
                          id="onboarding-model"
                          labelledBy="onboarding-models-title"
                          triggerIcon="cpu"
                          value={primary}
                          catalog={catalog}
                          placeholder={t("settings.modelPlaceholder")}
                          onChange={(next) => {
                            setPrimary(next);
                            if (fallback === next) setFallback("");
                          }}
                        />
                        <details className="provider-model-options">
                          <summary>{t("welcome.advanced")}</summary>
                          <ModelFields
                            idPrefix="onboarding"
                            catalog={catalog}
                            model={primary}
                            reasoning={reasoning}
                            fallback={fallback}
                            fallbackReasoning={fallbackReasoning}
                            onReasoning={setReasoning}
                            onFallback={setFallback}
                            onFallbackReasoning={setFallbackReasoning}
                          />
                        </details>
                      </>
                    ) : canSummarizeModel && !expanded ? (
                      modelSummary(modelName(primary), providerOfModel(primary, ""))
                    ) : (
                      <ModelFields
                        idPrefix="onboarding"
                        catalog={providers.length > 0 ? catalog : null}
                        model={primary}
                        reasoning={reasoning}
                        fallback={fallback}
                        fallbackReasoning={fallbackReasoning}
                        onModel={setPrimary}
                        onReasoning={setReasoning}
                        onFallback={setFallback}
                        onFallbackReasoning={setFallbackReasoning}
                        disabled={busy}
                      />
                    )}
                    {setup && expanded && canSummarizeModel && changeOptions(t("welcome.change"))}
                  </div>
                  {error ? notice(error) : null}
                  <div className="onboarding-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-lg"
                      onClick={() => void saveModels()}
                      disabled={busy}
                    >
                      {busy ? <span className="spinner" aria-hidden="true" /> : null}
                      {busy ? t("onboarding.providerSaving") : t(setup ? "settings.activateProvider" : firstRun ? "welcome.testModel" : "onboarding.providerSave")}
                    </button>
                    {(!setup || expanded || !canSummarizeModel) && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => openManual(false, "models")}
                        disabled={busy}
                      >
                        {t("onboarding.providerManual")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </>
          ) : null}
    </>
  );
}
