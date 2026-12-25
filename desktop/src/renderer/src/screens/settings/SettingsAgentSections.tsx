import { ProviderManager } from "../OnboardingScreen";
import { DecisionModelManager } from "../../components/screens/DecisionModelManager";
import { ModelProfilesManager } from "../../components/screens/ModelProfilesManager";
import { PermissionsSettings } from "../../components/screens/PermissionsSettings";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsAgentSections({ state }: { state: SettingsState }) {
  const { activeId, activeInstance, activeSection, agentDirty, agentError, agentLoading, agentUnavailable, profileScope, providerRevision, saveAgent, savedThreshold, savingAgent, setAgentError, setDecisionDirty, setProfilesDirty, setProviderRevision, setThreshold, settings, t, threshold } = state;
  return (
    <>
          <section id="settings-agent" className="card settings-card" hidden={activeSection !== "agent"}>
            <h2 className="settings-section-title">{t("settings.sectionAgent")}</h2>
            {profileScope}
            {activeInstance?.mode === "remote" ? (
              <p className="section-hint">{t("settings.agentReadOnly")}</p>
            ) : null}
            {activeId ? (
              <ModelProfilesManager
                key={`profiles:${activeId}:${providerRevision}`}
                activeId={activeId}
                onDirtyChange={setProfilesDirty}
              />
            ) : null}
            {activeId ? (
              <DecisionModelManager
                key={`decision:${activeId}:${providerRevision}`}
                activeId={activeId}
                onDirtyChange={setDecisionDirty}
              />
            ) : null}
            {agentLoading ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : agentUnavailable || !settings ? (
              <p className="empty-note">{t("settings.agentUnavailable")}</p>
            ) : (
              <>
                {activeInstance?.mode === "local" ? (
                  <div className="settings-subsection model-profile-provider-row">
                    <span className="field-label voice-heading">
                      {t("settings.manageProviders")}
                    </span>
                    <ProviderManager
                      key={activeInstance.id}
                      id={activeInstance.id}
                      refresh={() => setProviderRevision((n) => n + 1)}
                    />
                  </div>
                ) : null}
                <div className="settings-subsection">
                  <span className="field-label voice-heading">
                    {t("settings.tuning")}
                  </span>
                  <div className="field">
                    <label className="field-label" htmlFor="settings-compaction">
                      {t("settings.compactionThreshold")}
                    </label>
                    <div className="range-row">
                      <input
                        id="settings-compaction"
                        className="range"
                        type="range"
                        min={0.1}
                        max={0.95}
                        step={0.05}
                        value={threshold}
                        disabled={savingAgent}
                        onChange={(event) => setThreshold(Number(event.target.value))}
                      />
                      <span className="range-value">{`${Math.round(threshold * 100)}%`}</span>
                    </div>
                    <span className="field-hint">
                      {t("settings.compactionHint", {
                        percent: Math.round(threshold * 100),
                      })}
                    </span>
                  </div>
                </div>
                {agentError ? (
                  <p className="error-text" role="alert">
                    {agentError}
                  </p>
                ) : null}
                <div className={`settings-buttons settings-save${agentDirty ? " is-dirty" : ""}`}>
                  {agentDirty && (
                    <>
                      <span role="status">{t("settings.unsaved")}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={savingAgent}
                        onClick={() => {
                          setThreshold(savedThreshold);
                          setAgentError(null);
                        }}
                      >
                        {t("settings.revert")}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void saveAgent()}
                    disabled={savingAgent || !agentDirty}
                  >
                    {savingAgent ? <span className="spinner" aria-hidden="true" /> : null}
                    {t("common.save")}
                  </button>
                </div>
              </>
            )}
          </section>

          {activeId ? (
            <PermissionsSettings
              activeId={activeId}
              local={activeInstance?.mode === "local"}
              hidden={activeSection !== "permissions"}
            />
          ) : (
            <section
              id="settings-permissions"
              className="card settings-card"
              hidden={activeSection !== "permissions"}
            >
              <h2 className="settings-section-title">{t("settings.sectionPermissions")}</h2>
              <p className="empty-note">{t("settings.permissionsUnavailable")}</p>
            </section>
          )}
    </>
  );
}
