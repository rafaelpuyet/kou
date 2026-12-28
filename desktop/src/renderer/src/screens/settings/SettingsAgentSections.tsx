import { ProviderManager } from "../OnboardingScreen";
import { Advanced } from "../../components/screens/Advanced";
import { DecisionModelManager } from "../../components/screens/DecisionModelManager";
import { ModelProfilesManager } from "../../components/screens/ModelProfilesManager";
import { PermissionsSettings } from "../../components/screens/PermissionsSettings";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsAgentSections({ state }: { state: SettingsState }) {
  const { activeId, activeInstance, activeSection, providerRevision, setDecisionDirty, setProfilesDirty, setProviderRevision, t } = state;
  return (
    <>
          <section id="settings-agent" className="card settings-card" hidden={activeSection !== "agent"}>
            <h2 className="settings-section-title">{t("settings.sectionAgent")}</h2>
            <p className="section-hint">{t("settings.agentIntro")}</p>
            {activeInstance?.mode === "remote" ? (
              <p className="section-hint">{t("settings.agentReadOnly")}</p>
            ) : null}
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
            {activeId ? (
              <ModelProfilesManager
                key={`profiles:${activeId}:${providerRevision}`}
                activeId={activeId}
                onDirtyChange={setProfilesDirty}
              />
            ) : null}
            {activeId ? (
              <Advanced label={t("welcome.advanced")}>
                <DecisionModelManager
                  key={`decision:${activeId}:${providerRevision}`}
                  activeId={activeId}
                  onDirtyChange={setDecisionDirty}
                />
              </Advanced>
            ) : null}
            {!activeId && <p className="empty-note">{t("settings.agentUnavailable")}</p>}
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
