import type { VoiceDraft } from "../voice";
import { Icon } from "../../Icon";
import { useI18n } from "../../../i18n";

export function KeyControls({
  kind,
  hasKey,
  clearKey,
  keyLabel,
  keyOptional = false,
  idPrefix,
  draft,
  disabled,
  onChange,
}: {
  kind: "openai" | "stt";
  hasKey: boolean;
  clearKey: boolean;
  keyLabel: string;
  keyOptional?: boolean;
  idPrefix: string;
  draft: VoiceDraft;
  disabled: boolean;
  onChange: (patch: Partial<VoiceDraft>) => void;
}) {
  const { t } = useI18n();

  const id = kind === "openai" ? `${idPrefix}-voice-openai-key` : `${idPrefix}-stt-key`;
  const value = kind === "openai" ? draft.openaiApiKey : draft.sttApiKey;
  const placeholder = hasKey && !clearKey ? t("settings.sttApiKeyKeep") : "";
  const removed = kind === "openai" ? draft.openaiClearKey : draft.sttClearKey;
  const setPatch = (patch: Partial<VoiceDraft>) => onChange(patch);
  return (
    <div className="field">
      <label className="field-label field-label-icon" htmlFor={id}>
        <Icon name="key" size={14} />
        {keyLabel}
      </label>
      <div className="input-row">
        <input
          id={id}
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          disabled={disabled || clearKey}
          onChange={(event) =>
            setPatch(
              kind === "openai"
                ? { openaiApiKey: event.target.value, openaiClearKey: false }
                : { sttApiKey: event.target.value, sttClearKey: false },
            )
          }
        />
        {clearKey ? (
          <button
            type="button"
            className="btn btn-soft btn-sm"
            disabled={disabled}
            onClick={() =>
              setPatch(kind === "openai" ? { openaiClearKey: false } : { sttClearKey: false })
            }
          >
            {t("settings.sttApiKeyKeepBack")}
          </button>
        ) : hasKey ? (
          <button
            type="button"
            className="btn btn-soft btn-sm"
            disabled={disabled}
            onClick={() =>
              setPatch(
                kind === "openai"
                  ? { openaiClearKey: true, openaiApiKey: "" }
                  : { sttClearKey: true, sttApiKey: "" },
              )
            }
          >
            {t("settings.sttApiKeyRemove")}
          </button>
        ) : null}
      </div>
      <span className="voice-status">
        {removed ? (
          <span className="chip is-muted">{t("settings.sttApiKeyRemoved")}</span>
        ) : hasKey || value.trim() !== "" ? (
          <span className="chip">{t("settings.voiceConfigured")}</span>
        ) : keyOptional ? (
          <span className="chip is-muted">{t("settings.sttKeyOptional")}</span>
        ) : (
          <span className="chip is-muted">{t("settings.voiceMissingKey")}</span>
        )}
      </span>
    </div>
  );
}
