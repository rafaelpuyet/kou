import { Icon } from "../../Icon";
import { Advanced } from "../Advanced";
import { Segmented } from "../Segmented";
import { ModelStatusChip } from "./chip";
import {
  OPENAI_TTS_BASE_URL_PLACEHOLDER,
  OPENAI_TTS_MODEL_PLACEHOLDER,
  OPENAI_TTS_PROVIDER,
  OPENAI_TTS_VOICE_PLACEHOLDER,
} from "../voice";
import { KeyControls } from "./KeyControls";
import type { useVoiceFields } from "./useVoiceFields";

export function VoiceTtsSection(props: ReturnType<typeof useVoiceFields> & { idPrefix: string }) {
  const { idPrefix, changeLanguage, disabled, draft, isOpenAiTts, isPhonon, languages, onChange, onPrepare, runVoiceTest, setTestText, styles, t, testText, testVoice, ttsInvalid, ttsResult, ttsStatus, ttsTesting } = props;

  return (
      <div className="voice-section">
        <span className="field-label field-label-icon voice-heading">
          <Icon name="waveform" size={14} />
          {t("settings.voiceOutput")}
        </span>
        {isPhonon ? (
          <>
            <ModelStatusChip
              status={ttsStatus}
              onRetry={onPrepare ? () => onPrepare({ tts: true }) : undefined}
            />
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-style`}>
                {t("settings.voiceStyle")}
              </label>
              <select
                id={`${idPrefix}-voice-style`}
                className="select"
                value={draft.style}
                disabled={disabled}
                onChange={(event) => onChange({ style: event.target.value })}
              >
                {styles.map((style) => (
                  <option key={style} value={style}>
                    {style === "" ? t("settings.voiceDefault") : style}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-language`}>
                {t("settings.voiceLanguage")}
              </label>
              <select
                id={`${idPrefix}-voice-language`}
                className="select"
                value={draft.language}
                disabled={disabled}
                onChange={(event) => changeLanguage(event.target.value)}
              >
                {languages.map((entry) => (
                  <option key={entry.code} value={entry.code}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-speed`}>
                {t("settings.voiceSpeed")}
              </label>
              <div className="range-row">
                <input
                  id={`${idPrefix}-voice-speed`}
                  className="range"
                  type="range"
                  min={0.5}
                  max={3}
                  step={0.1}
                  value={draft.speed}
                  disabled={disabled}
                  onChange={(event) => onChange({ speed: Number(event.target.value) })}
                />
                <span className="range-value">{`${draft.speed.toFixed(1)}×`}</span>
              </div>
            </div>
          </>
        ) : null}
        {ttsInvalid ? (
          <span className="field-hint voice-validation" role="alert">
            {t(ttsInvalid)}
          </span>
        ) : null}
        {testVoice ? (
            <div className="voice-test-row">
              <button
                type="button"
                className="btn btn-soft btn-sm"
                onClick={() => void runVoiceTest()}
                disabled={disabled || ttsTesting}
              >
                {ttsTesting ? <span className="spinner" aria-hidden="true" /> : <Icon name="play" size={14} />}
                {ttsTesting ? t("settings.voiceTesting") : t("settings.voiceTest")}
              </button>
              {ttsResult ? (
                <span
                  className={`test-result ${ttsResult.ok ? "is-ok" : "is-fail"}`}
                  role={ttsResult.ok ? "status" : "alert"}
                >
                  {ttsResult.text}
                </span>
              ) : null}
            </div>
        ) : null}
        <Advanced label={t("settings.voiceAdvanced")} open={!isPhonon}>
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-voice-engine`}>
            {t("settings.voiceEngine")}
          </label>
          <select
            id={`${idPrefix}-voice-engine`}
            className="select"
            value={draft.engine}
            disabled={disabled}
            onChange={(event) => onChange({ engine: event.target.value })}
          >
            {draft.engines.map((engine) => (
              <option key={engine} value={engine}>
                {engine === "phonon"
                  ? t("settings.voiceEnginePhonon")
                  : engine === OPENAI_TTS_PROVIDER
                    ? t("settings.voiceEngineOpenai")
                    : engine}
              </option>
            ))}
          </select>
        </div>
        {isOpenAiTts ? (
          <>
            <span className="field-hint">{t("settings.voiceOpenAiHint")}</span>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-openai-url`}>
                {t("settings.voiceBaseUrl")}
              </label>
              <input
                id={`${idPrefix}-voice-openai-url`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={OPENAI_TTS_BASE_URL_PLACEHOLDER}
                value={draft.openaiBaseUrl}
                disabled={disabled}
                onChange={(event) => onChange({ openaiBaseUrl: event.target.value })}
              />
            </div>
            <KeyControls
              kind="openai"
              hasKey={draft.openaiHasKey}
              clearKey={draft.openaiClearKey}
              keyLabel={t("settings.voiceApiKey")}
              keyOptional
              idPrefix={idPrefix}
              draft={draft}
              disabled={disabled}
              onChange={onChange}
            />
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-openai-model`}>
                {t("settings.voiceModel")}
              </label>
              <input
                id={`${idPrefix}-voice-openai-model`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={OPENAI_TTS_MODEL_PLACEHOLDER}
                value={draft.openaiModel}
                disabled={disabled}
                onChange={(event) => onChange({ openaiModel: event.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-openai-voice`}>
                {t("settings.voiceRemoteVoice")}
              </label>
              <input
                id={`${idPrefix}-voice-openai-voice`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={OPENAI_TTS_VOICE_PLACEHOLDER}
                value={draft.openaiVoice}
                disabled={disabled}
                onChange={(event) => onChange({ openaiVoice: event.target.value })}
              />
            </div>
            <Segmented
              name={`${idPrefix}-voice-openai-format`}
              label={t("settings.voiceFormat")}
              value={draft.openaiFormat}
              disabled={disabled}
              options={[
                { value: "mp3", label: "MP3" },
                { value: "wav", label: "WAV" },
              ]}
              onChange={(value) =>
                onChange({ openaiFormat: value === "wav" ? "wav" : "mp3" })
              }
            />
          </>
        ) : !isPhonon ? (
          <span className="field-hint">{t("settings.voiceExternalHint")}</span>
        ) : null}
        {testVoice ? (
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-voice-test-text`}>
                {t("settings.voiceTestCustomLabel")}
              </label>
              <input
                id={`${idPrefix}-voice-test-text`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("settings.voiceTestCustomPlaceholder")}
                value={testText}
                disabled={disabled}
                onChange={(event) => setTestText(event.target.value)}
              />
            </div>
        ) : null}
        </Advanced>
      </div>
  );
}
