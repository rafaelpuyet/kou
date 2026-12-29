import { ModelsSection } from "../../components/screens/ModelsSection";
import { PermissionsSettings } from "../../components/screens/PermissionsSettings";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsAgentSections({ state }: { state: SettingsState }) {
  const { activeId, activeInstance, activeSection, setProfilesDirty, t } = state;
  return (
    <>
          <section id="settings-agent" className="card settings-card" hidden={activeSection !== "agent"}>
            <h2 className="settings-section-title">{t("settings.sectionAgent")}</h2>
            <p className="section-hint">{t("settings.agentIntro")}</p>
            {activeId ? (
              <ModelsSection
                key={activeId}
                activeId={activeId}
                local={activeInstance?.mode === "local"}
                onDirtyChange={setProfilesDirty}
              />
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
