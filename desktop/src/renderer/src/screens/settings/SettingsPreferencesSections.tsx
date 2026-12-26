import type { LanguagePref, ThemePref } from "../../../../shared/types";
import { Segmented } from "../../components/screens/Segmented";
import { ShortcutRecorder } from "../../components/screens/ShortcutRecorder";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } from "../../../../shared/shortcut";
import { SwitchRow } from "./SwitchRow";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsPreferencesSections({ state }: { state: SettingsState }) {
  const {activeSection, captureShortcutError, changeCaptureShortcut, changeDictationShortcut, dictationShortcutError, prefs, setPrefs, t} = state;
  return (
    <>
          <section id="settings-appearance" className="card settings-card" hidden={activeSection !== "appearance"}>
            <h2 className="settings-section-title">{t("settings.sectionAppearance")}</h2>
            <h3 className="settings-heading">{t("settings.look")}</h3>
            <Segmented
              name="settings-theme"
              label={t("settings.theme")}
              value={prefs.theme}
              options={[
                {
                  value: "system",
                  label: t("theme.system"),
                },
                {
                  value: "light",
                  label: t("theme.light"),
                },
                {
                  value: "dark",
                  label: t("theme.dark"),
                },
              ]}
              onChange={(value) => void setPrefs({ theme: value as ThemePref })}
            />
            <Segmented
              name="settings-language"
              label={t("settings.language")}
              value={prefs.language}
              options={[
                { value: "system", label: t("language.system") },
                { value: "en", label: t("language.en") },
                { value: "es", label: t("language.es") },
              ]}
              onChange={(value) => void setPrefs({ language: value as LanguagePref })}
            />
            <h3 className="settings-heading">{t("settings.alerts")}</h3>
            <SwitchRow
              id="settings-notifications"
              label={t("settings.notifications")}
              hint={t("settings.notificationsHint")}
              checked={prefs.notifications}
              onChange={(value) => void setPrefs({ notifications: value })}
            />
            <h3 className="settings-heading">{t("settings.thisComputer")}</h3>
            <SwitchRow
              id="settings-start-login"
              label={t("settings.startAtLogin")}
              checked={prefs.startAtLogin}
              onChange={(value) => void setPrefs({ startAtLogin: value })}
            />
            <SwitchRow
              id="settings-close-tray"
              label={t("settings.closeToTray")}
              hint={t("settings.closeToTrayHint")}
              checked={prefs.closeToTray}
              onChange={(value) => void setPrefs({ closeToTray: value })}
            />
            <h3 className="settings-heading">{t("settings.shortcuts")}</h3>
            <div className="settings-switch-row">
              <div className="settings-switch-text">
                <span className="settings-switch-label">{t("settings.captureShortcut")}</span>
                <span className="settings-switch-hint">{t("settings.captureShortcutHint")}</span>
              </div>
              <div className="settings-shortcut-controls">
                <ShortcutRecorder
                  id="settings-capture-shortcut"
                  value={prefs.captureShortcut}
                  onChange={(accelerator) => void changeCaptureShortcut(accelerator)}
                />
                {prefs.captureShortcut !== DEFAULT_CAPTURE_SHORTCUT ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void changeCaptureShortcut(DEFAULT_CAPTURE_SHORTCUT)}
                  >
                    {t("settings.captureShortcutReset")}
                  </button>
                ) : null}
              </div>
            </div>
            {captureShortcutError ? (
              <p className="error-text" role="alert">
                {t("settings.captureShortcutFailed")}
              </p>
            ) : null}
            <div className="settings-switch-row">
              <div className="settings-switch-text">
                <span className="settings-switch-label">{t("settings.dictationShortcut")}</span>
                <span className="settings-switch-hint">{t("settings.dictationShortcutHint")}</span>
              </div>
              <div className="settings-shortcut-controls">
                <ShortcutRecorder
                  id="settings-dictation-shortcut"
                  value={prefs.dictationShortcut}
                  ariaLabel={t("settings.dictationShortcut")}
                  onChange={(accelerator) => void changeDictationShortcut(accelerator)}
                />
                {prefs.dictationShortcut !== DEFAULT_DICTATION_SHORTCUT ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void changeDictationShortcut(DEFAULT_DICTATION_SHORTCUT)}
                  >
                    {t("settings.captureShortcutReset")}
                  </button>
                ) : null}
              </div>
            </div>
            {dictationShortcutError ? (
              <p className="error-text" role="alert">
                {t("settings.dictationShortcutFailed")}
              </p>
            ) : null}
          </section>
    </>
  );
}
