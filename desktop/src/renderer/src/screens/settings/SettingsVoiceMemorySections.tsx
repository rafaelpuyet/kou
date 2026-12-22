import { Icon } from "../../components/Icon";
import { MemoryFields } from "../../components/screens/MemoryFields";
import { Segmented } from "../../components/screens/Segmented";
import { VoiceFields } from "../../components/screens/VoiceFields";
import { draftFromSettings, sttTestSettings, ttsTestSettings } from "../../components/screens/voice";
import { draftFromMemorySettings } from "../../components/screens/memory";
import { apiFor } from "../../session/manager";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsVoiceMemorySections({ state }: { state: SettingsState }) {
  const { activeId, activeSection, addEngine, agentLoading, changeMemoryDraft, changeVoiceDraft, changedMemory, changedVoice, engineDraft, engineError, engineOpen, memoryDraft, memoryError, prepareMemory, prepareVoice, profileScope, saveMemory, saveVoice, savingEngine, savingMemory, savingVoice, setEngineDraft, setEngineError, setEngineOpen, setMemoryDraft, setMemoryError, setVoiceDraft, setVoiceError, settings, t, voiceDraft, voiceError } = state;
  return (
    <>
          <section id="settings-voice" className="card settings-card" hidden={activeSection !== "voice"}>
            <h2 className="settings-section-title">{t("settings.sectionVoice")}</h2>
            {profileScope}
            {agentLoading ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : !settings ? (
              <p className="empty-note">{t("settings.voiceNone")}</p>
            ) : (
              <>
                <p className="section-hint">{t("settings.voiceScope")}</p>
                <div className="settings-speech">
                <VoiceFields
                  idPrefix="settings"
                  draft={voiceDraft}
                  disabled={savingVoice || savingEngine}
                  models={settings.voice.models}
                  onChange={changeVoiceDraft}
                  onPrepare={(options) => void prepareVoice(options)}
                  testVoice={async (draft, text) => {
                    if (!activeId) return { ok: false, error: t("common.error") };
                    try {
                      const api = await apiFor(activeId);
                      return await api.voiceTest(text, ttsTestSettings(draft));
                    } catch (caught) {
                      return {
                        ok: false,
                        error: caught instanceof Error ? caught.message : t("common.error"),
                      };
                    }
                  }}
                  testStt={async (draft, audio, filename) => {
                    if (!activeId) return { ok: false, error: t("common.error") };
                    try {
                      const api = await apiFor(activeId);
                      return await api.voiceTestTranscribe(audio, filename, sttTestSettings(draft));
                    } catch (caught) {
                      return {
                        ok: false,
                        error: caught instanceof Error ? caught.message : t("common.error"),
                      };
                    }
                  }}
                />
                </div>
                <div className="settings-reveal">
                  <button
                    type="button"
                    className="btn btn-soft btn-sm"
                    aria-expanded={engineOpen}
                    disabled={savingEngine}
                    onClick={() => {
                      setEngineOpen((value) => !value);
                      setEngineError(null);
                    }}
                  >
                    <Icon name={engineOpen ? "x" : "plus"} size={15} />
                    <span>{t("settings.voiceEngineAdd")}</span>
                  </button>
                </div>
                {engineOpen ? (
                  <div className="settings-panel voice-engine-form">
                    <div className="field">
                      <label className="field-label" htmlFor="settings-engine-name">
                        {t("settings.voiceEngineName")}
                      </label>
                      <input
                        id="settings-engine-name"
                        className="input"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="piper"
                        value={engineDraft.name}
                        disabled={savingEngine}
                        onChange={(event) =>
                          setEngineDraft((current) => ({ ...current, name: event.target.value }))
                        }
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="settings-engine-command">
                        {t("settings.voiceEngineCommand")}
                      </label>
                      <input
                        id="settings-engine-command"
                        className="input"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="piper"
                        value={engineDraft.command}
                        disabled={savingEngine}
                        onChange={(event) =>
                          setEngineDraft((current) => ({
                            ...current,
                            command: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="settings-engine-args">
                        {t("settings.voiceEngineArgs")}
                      </label>
                      <textarea
                        id="settings-engine-args"
                        className="textarea voice-engine-args"
                        rows={4}
                        spellCheck={false}
                        placeholder={"-t\n{text}\n--write-media\n{output}"}
                        value={engineDraft.args}
                        disabled={savingEngine}
                        onChange={(event) =>
                          setEngineDraft((current) => ({ ...current, args: event.target.value }))
                        }
                      />
                      <span className="field-hint">{t("settings.voiceEngineArgsHint")}</span>
                    </div>
                    <Segmented
                      name="settings-engine-format"
                      label={t("settings.voiceEngineFormat")}
                      value={engineDraft.format}
                      disabled={savingEngine}
                      options={[
                        { value: "wav", label: "WAV" },
                        { value: "mp3", label: "MP3" },
                      ]}
                      onChange={(value) =>
                        setEngineDraft((current) => ({
                          ...current,
                          format: value === "mp3" ? "mp3" : "wav",
                        }))
                      }
                    />
                    {engineError ? (
                      <p className="error-text" role="alert">
                        {engineError}
                      </p>
                    ) : null}
                    <div className="settings-buttons">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void addEngine()}
                        disabled={savingEngine}
                      >
                        {savingEngine ? <span className="spinner" aria-hidden="true" /> : null}
                        {t("settings.voiceEngineSave")}
                      </button>
                    </div>
                  </div>
                ) : null}
                {voiceError ? (
                  <p className="error-text" role="alert">
                    {voiceError}
                  </p>
                ) : null}
                <div className={`settings-buttons settings-save${changedVoice ? " is-dirty" : ""}`}>
                  {changedVoice && (
                    <>
                      <span role="status">{t("settings.unsaved")}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={savingVoice || savingEngine}
                        onClick={() => {
                          setVoiceDraft(draftFromSettings(settings));
                          setVoiceError(null);
                        }}
                      >
                        {t("settings.revert")}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void saveVoice()}
                    disabled={savingVoice || savingEngine || !changedVoice}
                  >
                    {savingVoice ? <span className="spinner" aria-hidden="true" /> : null}
                    {t("common.save")}
                  </button>
                </div>
              </>
            )}
          </section>

          <section id="settings-memory" className="card settings-card" hidden={activeSection !== "memory"}>
            <h2 className="settings-section-title">{t("settings.sectionMemory")}</h2>
            {profileScope}
            {agentLoading ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : !settings ? (
              <p className="empty-note">{t("settings.memoryNone")}</p>
            ) : (
              <>
                <p className="section-hint">{t("settings.memoryScope")}</p>
                <div className="settings-speech">
                  <MemoryFields
                    idPrefix="settings"
                    draft={memoryDraft}
                    disabled={savingMemory}
                    models={settings.memory.models}
                    onChange={changeMemoryDraft}
                    onPrepare={(options) => void prepareMemory(options)}
                  />
                </div>
                {memoryError ? (
                  <p className="error-text" role="alert">
                    {memoryError}
                  </p>
                ) : null}
                <div className={`settings-buttons settings-save${changedMemory ? " is-dirty" : ""}`}>
                  {changedMemory && (
                    <>
                      <span role="status">{t("settings.unsaved")}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={savingMemory}
                        onClick={() => {
                          setMemoryDraft(draftFromMemorySettings(settings));
                          setMemoryError(null);
                        }}
                      >
                        {t("settings.revert")}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void saveMemory()}
                    disabled={savingMemory || !changedMemory}
                  >
                    {savingMemory ? <span className="spinner" aria-hidden="true" /> : null}
                    {t("common.save")}
                  </button>
                </div>
              </>
            )}
          </section>
    </>
  );
}
