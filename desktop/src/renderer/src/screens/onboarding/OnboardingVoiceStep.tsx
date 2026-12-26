import { Icon } from "../../components/Icon";
import { ModelStatusChip, VoiceFields } from "../../components/screens/VoiceFields";
import { localSttModelId, sttTestSettings, ttsTestSettings } from "../../components/screens/voice";
import type { OnboardingController } from "./OnboardingScreen";

export function OnboardingVoiceStep({ state }: { state: OnboardingController }) {
  const { changeOptions, changeVoiceDraft, expanded, finishVoice, goBack, localRef, notice, prepareOnboardingVoice, step, t, voiceDraft, voiceError, voiceLocal, voiceModels, voiceSaving, voiceValid } = state;
  return (
    <>
          {step === "voice" ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm onboarding-back"
                onClick={goBack}
                disabled={voiceSaving}
              >
                <Icon name="arrowLeft" size={16} />
                {t("onboarding.backToStart")}
              </button>
              <div>
                <h1 className="onboarding-title" tabIndex={-1}>
                  {t("onboarding.voiceTitle")}
                </h1>
                <p className="onboarding-subtitle">{t("welcome.voiceHelp")}</p>
              </div>
              {!expanded && voiceValid ? (
                <div className="welcome-speech">
                  <div className="welcome-method">
                    <Icon name="waveform" size={20} />
                    <div>
                      <strong>{t("settings.voiceOutput")}</strong>
                      <span>
                        {voiceLocal.tts ? t("settings.voiceEnginePhonon") : voiceDraft.engine}
                      </span>
                    </div>
                    {voiceLocal.tts && (
                      <ModelStatusChip
                        status={voiceModels?.tts}
                        onRetry={() => void prepareOnboardingVoice({ tts: true })}
                      />
                    )}
                  </div>
                  <div className="welcome-method">
                    <Icon name="mic" size={20} />
                    <div>
                      <strong>{t("settings.voiceStt")}</strong>
                      <span>
                        {voiceLocal.stt
                          ? t("settings.sttProviderLocal")
                          : voiceDraft.sttProvider === "auto"
                            ? t("settings.sttProviderAuto")
                            : voiceDraft.sttProvider}
                      </span>
                    </div>
                    {voiceLocal.stt && (
                      <ModelStatusChip
                        status={voiceModels?.stt}
                        onRetry={() =>
                          void prepareOnboardingVoice({ sttModel: localSttModelId(voiceDraft) })
                        }
                      />
                    )}
                  </div>
                  {changeOptions(t("welcome.customize"))}
                </div>
              ) : (
                <div className="onboarding-panel">
                  <VoiceFields
                    idPrefix="onboarding"
                    draft={voiceDraft}
                    disabled={voiceSaving}
                    models={voiceModels}
                    onChange={changeVoiceDraft}
                    onPrepare={(options) => void prepareOnboardingVoice(options)}
                    testVoice={async (draft, text) => {
                      const context = localRef.current;
                      if (!context) return { ok: false, error: t("common.error") };
                      try {
                        return await context.api.voiceTest(text, ttsTestSettings(draft));
                      } catch (caught) {
                        return {
                          ok: false,
                          error: caught instanceof Error ? caught.message : t("common.error"),
                        };
                      }
                    }}
                    testStt={async (draft, audio, filename) => {
                      const context = localRef.current;
                      if (!context) return { ok: false, error: t("common.error") };
                      try {
                        return await context.api.voiceTestTranscribe(
                          audio,
                          filename,
                          sttTestSettings(draft),
                        );
                      } catch (caught) {
                        return {
                          ok: false,
                          error: caught instanceof Error ? caught.message : t("common.error"),
                        };
                      }
                    }}
                  />
                </div>
              )}
              {expanded && voiceValid && changeOptions(t("welcome.customize"))}
              {voiceSaving && (voiceLocal.stt || voiceLocal.tts) ? (
                <span className="field-hint voice-waiting">
                  {t("onboarding.voiceWaitingLocal")}
                </span>
              ) : null}
              {voiceError ? notice(voiceError) : null}
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => void finishVoice()}
                  disabled={voiceSaving || !voiceValid}
                >
                  {voiceSaving ? <span className="spinner" aria-hidden="true" /> : null}
                  {t("onboarding.voiceSave")}
                </button>
              </div>
            </>
          ) : null}
    </>
  );
}
