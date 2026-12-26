import { formatDuration } from "../../../lib/format";
import { Icon } from "../../Icon";
import { Advanced } from "../Advanced";
import { Segmented } from "../Segmented";
import { ModelStatusChip } from "./chip";
import {
  DEFAULT_STT_MODEL,
  LOCAL_STT_MODELS,
  STT_PROVIDERS,
} from "../voice";
import { KeyControls } from "./KeyControls";
import type { useVoiceFields } from "./useVoiceFields";

export function VoiceSttSection(props: ReturnType<typeof useVoiceFields> & { idPrefix: string }) {
  const { idPrefix, changeSttProvider, disabled, draft, localSttExpected, localSttValue, onChange, onPrepare, startSttTest, stopAndTranscribe, sttHintKey, sttInvalid, sttKeyLabel, sttLanguages, sttModelPlaceholder, sttProvider, sttResult, sttStatus, sttTesting, t, testStt, voiceRecording } = props;

  return (
      <div className="voice-section">
        <span className="field-label field-label-icon voice-heading">
          <Icon name="mic" size={14} />
          {t("settings.voiceStt")}
        </span>
        {sttProvider === "local" ? (
            <ModelStatusChip
              status={sttStatus}
              onRetry={
                onPrepare ? () => onPrepare({ sttModel: localSttExpected }) : undefined
              }
            />
        ) : null}
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-stt-language`}>
            {t("settings.sttLanguage")}
          </label>
          <select
            id={`${idPrefix}-stt-language`}
            className="select"
            value={draft.sttLanguage}
            disabled={disabled}
            onChange={(event) => onChange({ sttLanguage: event.target.value })}
          >
            <option value="">{t("settings.voiceLanguageAuto")}</option>
            {sttLanguages.map((entry) => (
              <option key={entry.code} value={entry.code}>
                {entry.label}
              </option>
            ))}
          </select>
        </div>
        {sttInvalid ? (
          <span className="field-hint voice-validation" role="alert">
            {t(sttInvalid)}
          </span>
        ) : null}
        {testStt ? (
          <div className="voice-test-row">
            {voiceRecording.recording ? (
              <>
                <span className="field-hint">
                  {t("settings.sttTestRecording", { time: formatDuration(voiceRecording.seconds) })}
                </span>
                <button
                  type="button"
                  className="btn btn-soft btn-sm"
                  onClick={stopAndTranscribe}
                  disabled={disabled || sttTesting}
                >
                  <Icon name="stop" size={14} />
                  {t("settings.sttTestStop")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => voiceRecording.cancel()}
                  disabled={sttTesting}
                >
                  {t("settings.sttTestCancel")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-soft btn-sm"
                onClick={() => void startSttTest()}
                disabled={disabled || sttTesting}
              >
                {sttTesting ? <span className="spinner" aria-hidden="true" /> : <Icon name="mic" size={16} />}
                {sttTesting ? t("settings.sttTesting") : t("settings.sttTest")}
              </button>
            )}
            {sttResult ? (
              <span
                className={`test-result ${sttResult.ok ? "is-ok" : "is-fail"}`}
                role={sttResult.ok ? "status" : "alert"}
              >
                {sttResult.text}
              </span>
            ) : null}
          </div>
        ) : null}
        <Advanced label={t("settings.sttAdvanced")} open={sttProvider !== "local"}>
        <Segmented
          name={`${idPrefix}-stt-provider`}
          label={t("settings.sttProvider")}
          value={sttProvider}
          disabled={disabled}
          options={STT_PROVIDERS.map((provider) => ({
            value: provider,
            label:
              provider === "auto"
                ? t("settings.sttProviderAuto")
                : provider === "local"
                  ? t("settings.sttProviderLocal")
                  : t("settings.sttProviderOpenai"),
          }))}
          onChange={changeSttProvider}
        />
        <span className="field-hint">{t(sttHintKey)}</span>
        {sttProvider === "local" ? (
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-stt-model-select`}>
                {t("settings.sttLocalModel")}
              </label>
              <select
                id={`${idPrefix}-stt-model-select`}
                className="select"
                value={localSttValue}
                disabled={disabled}
                onChange={(event) => onChange({ sttModel: event.target.value })}
              >
                {LOCAL_STT_MODELS.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {`${entry.label} · ${entry.size}`}
                  </option>
                ))}
              </select>
              <span className="field-hint">
                {t("settings.sttLocalDefaultNote", { model: DEFAULT_STT_MODEL })}
              </span>
            </div>
        ) : (
          <>
            {sttProvider === "openai" ? (
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-stt-base-url`}>
                  {t("settings.sttBaseUrl")}
                </label>
                <input
                  id={`${idPrefix}-stt-base-url`}
                  className="input"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("settings.sttBaseUrlPlaceholder")}
                  value={draft.sttBaseUrl}
                  disabled={disabled}
                  onChange={(event) => onChange({ sttBaseUrl: event.target.value })}
                />
              </div>
            ) : null}
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-stt-model`}>
                {t("settings.sttModel")}
              </label>
              <input
                id={`${idPrefix}-stt-model`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={sttModelPlaceholder}
                value={draft.sttModel}
                disabled={disabled}
                onChange={(event) => onChange({ sttModel: event.target.value })}
              />
              <span className="field-hint">{t("settings.sttDefaultNote")}</span>
            </div>
            <KeyControls
              kind="stt"
              hasKey={draft.sttHasKey}
              clearKey={draft.sttClearKey}
              keyLabel={sttKeyLabel}
              keyOptional
              idPrefix={idPrefix}
              draft={draft}
              disabled={disabled}
              onChange={onChange}
            />
          </>
        )}
        </Advanced>
      </div>
  );
}
