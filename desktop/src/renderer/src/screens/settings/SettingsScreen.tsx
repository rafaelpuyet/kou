import { flushSync } from "react-dom";
import { KouAvatar } from "../../components/KouAvatar";
import { Icon } from "../../components/Icon";
import { SettingsSearch } from "../../components/screens/SettingsSearch";
import { useSettingsScreen } from "./useSettingsScreen";
import { SECTIONS, type SectionId } from "./types";
import { SettingsPreferencesSections } from "./SettingsPreferencesSections";
import { SettingsAgentSections } from "./SettingsAgentSections";
import { SettingsVoiceMemorySections } from "./SettingsVoiceMemorySections";
import { SettingsRemoteSections } from "./SettingsRemoteSections";

export function SettingsScreen() {
  const state = useSettingsScreen();
  const {activeSection, changedAgent, changedEngine, changedMemory, changedVoice, closeSettings, goToSection, leaveRef, navGroups, pending, savingAgent, savingEngine, savingMemory, savingVoice, screenRef, t} = state;
  function revealSection(sectionId: string) {
    if (!(SECTIONS as readonly string[]).includes(sectionId)) return;
    flushSync(() => goToSection(sectionId as SectionId));
  }
  return (
    <div ref={screenRef} className="screen settings-screen">
      <div className="screen-header">
        <button
          type="button"
          className="icon-btn"
          aria-label={t("common.back")}
          disabled={savingVoice || savingEngine || savingAgent || savingMemory}
          onClick={() => pending ? leaveRef.current?.showModal() : closeSettings()}
        >
          <Icon name="arrowLeft" size={20} />
        </button>
        <h1 className="screen-title">{t("settings.title")}</h1>
        <SettingsSearch onReveal={revealSection} />
        <dialog className="settings-leave" ref={leaveRef} aria-labelledby="leave-settings-title">
          <h2 className="dialog-title" id="leave-settings-title">{t("settings.unsaved")}</h2>
          <p>{[changedAgent && t("settings.sectionAgent"), changedVoice && t("settings.sectionVoice"), changedMemory && t("settings.sectionMemory"), changedEngine && t("settings.voiceEngineAdd")].filter(Boolean).join(" · ")}</p>
          <div className="dialog-actions">
            <button type="button" className="btn btn-soft" onClick={() => leaveRef.current?.close()}>
              {t("settings.stay")}
            </button>
            <button type="button" className="btn btn-danger" onClick={() => closeSettings()}>
              {t("settings.leave")}
            </button>
          </div>
        </dialog>
      </div>

      <div className="settings-body">
        <nav className="settings-nav" aria-label={t("settings.nav")}>
          {navGroups.map((group) => (
            <div className="settings-nav-group" key={group.key}>
              <span className="settings-nav-heading">
                {group.context && <KouAvatar identity={group.context} size={24} />}
                <span className="settings-nav-heading-label">{group.label}</span>
                {group.context ? (
                  <span className="settings-nav-context" title={group.context}>
                    {group.context}
                  </span>
                ) : null}
              </span>
              {group.items.map((item) => {
                const active = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-nav-item${active ? " is-active" : ""}`}
                    aria-controls={`settings-${item.id}`}
                    aria-current={active ? "true" : undefined}
                    onClick={() => goToSection(item.id)}
                  >
                    <Icon name={item.icon} size={20} filled={active} />
                    <span>{item.label}</span>
                    {((item.id === "agent" && changedAgent) || (item.id === "voice" && (changedVoice || changedEngine)) || (item.id === "memory" && changedMemory)) && (
                      <span className="settings-pending" title={t("settings.unsaved")}>
                        <span className="sr-only">{t("settings.unsaved")}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="settings-content">
          <SettingsPreferencesSections state={state} />
          <SettingsAgentSections state={state} />
          <SettingsVoiceMemorySections state={state} />
          <SettingsRemoteSections state={state} />
        </div>
      </div>
    </div>
  );
}
