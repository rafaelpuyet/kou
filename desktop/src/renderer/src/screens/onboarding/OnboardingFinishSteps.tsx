import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../api/models";
import { Icon } from "../../components/Icon";
import { MemoryFields } from "../../components/screens/MemoryFields";
import { ModelStatusChip } from "../../components/screens/VoiceFields";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingFinishSteps({ state }: { state: OnboardingController }) {
  const { busy, changeMemoryDraft, changeOptions, error, expanded, finishMemory, goBack, memoryDraft, memoryError, memoryLocal, memoryModels, memorySaving, memoryValid, notice, pendingRef, prepareOnboardingMemory, profileName, remote, sessionName, setError, setProfileName, setSessionName, step, submitSessionName, t } = state;
  return (
    <>
          {step === "memory" ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm onboarding-back"
                onClick={goBack}
                disabled={memorySaving}
              >
                <Icon name="arrowLeft" size={16} />
                {t("onboarding.backToStart")}
              </button>
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t("onboarding.memoryTitle")}
                </h1>
                <p className="onboarding-subtitle">{t("welcome.memoryHelp")}</p>
              </div>
              {!expanded && memoryValid ? (
                <div className="welcome-speech">
                  <div className="welcome-method">
                    <Icon name="layers" size={20} />
                    <div>
                      <strong>{t("settings.memoryEmbedding")}</strong>
                      <span>
                        {memoryDraft.embedderProvider === "local"
                          ? DEFAULT_EMBEDDING_MODEL
                          : memoryDraft.embedderModel}
                      </span>
                    </div>
                    {memoryDraft.embedderProvider === "local" && (
                      <ModelStatusChip
                        status={memoryModels?.embedder}
                        onRetry={() =>
                          void prepareOnboardingMemory({ embedderModel: DEFAULT_EMBEDDING_MODEL })
                        }
                      />
                    )}
                  </div>
                  <div className="welcome-method">
                    <Icon name="rank" size={20} />
                    <div>
                      <strong>{t("settings.memoryReranker")}</strong>
                      <span>
                        {!memoryDraft.rerankerEnabled
                          ? t("settings.memoryProviderOff")
                          : memoryDraft.rerankerProvider === "local"
                            ? DEFAULT_RERANKER_MODEL
                            : memoryDraft.rerankerModel}
                      </span>
                    </div>
                    {memoryLocal.reranker && (
                      <ModelStatusChip
                        status={memoryModels?.reranker}
                        onRetry={() =>
                          void prepareOnboardingMemory({ rerankerModel: DEFAULT_RERANKER_MODEL })
                        }
                      />
                    )}
                  </div>
                  {changeOptions(t("welcome.customize"))}
                </div>
              ) : (
                <div className="onboarding-panel">
                  <MemoryFields
                    idPrefix="onboarding"
                    draft={memoryDraft}
                    disabled={memorySaving}
                    models={memoryModels}
                    onChange={changeMemoryDraft}
                    onPrepare={(options) => void prepareOnboardingMemory(options)}
                  />
                </div>
              )}
              {expanded && memoryValid && changeOptions(t("welcome.customize"))}
              {memorySaving && (memoryLocal.embedder || memoryLocal.reranker) ? (
                <span className="field-hint voice-waiting">
                  {t("onboarding.memoryWaitingLocal")}
                </span>
              ) : null}
              {memoryError ? notice(memoryError) : null}
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => void finishMemory()}
                  disabled={memorySaving || !memoryValid}
                >
                  {memorySaving ? <span className="spinner" aria-hidden="true" /> : null}
                  {t("onboarding.memorySave")}
                </button>
              </div>
            </>
          ) : null}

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
                  {t("onboarding.sessionTitle")}
                </h1>
              </div>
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
                  <div className="welcome-session-preview">
                    <Icon name="chat" size={18} />
                    <span>{profileName.trim() || pendingRef.current?.instanceName}</span>
                    <Icon name="chevronRight" size={14} />
                    <strong>{sessionName.trim() || t("onboarding.sessionPlaceholder")}</strong>
                  </div>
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
