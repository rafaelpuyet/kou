import type { LocalModelStatus, MemoryModelsStatus } from "../../api/models";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../api/models";
import { useI18n } from "../../i18n";
import { Icon } from "../Icon";
import { Segmented } from "./Segmented";
import { ModelStatusChip } from "./VoiceFields";
import {
  EMBEDDING_MODEL_PLACEHOLDER,
  EMBEDDING_SIZE_LABEL,
  MEMORY_BASE_URL_PLACEHOLDER,
  RERANKER_MODEL_PLACEHOLDER,
  RERANKER_SIZE_LABEL,
  validateMemoryDraft,
  type MemoryDraft,
  type MemoryPrepareOptions,
} from "./memory";

interface MemoryFieldsProps {
  idPrefix: string;
  draft: MemoryDraft;
  disabled?: boolean;
  models?: MemoryModelsStatus;
  onChange: (patch: Partial<MemoryDraft>) => void;
  onPrepare?: (options: MemoryPrepareOptions) => void;
}

function statusForModel(
  status: LocalModelStatus | undefined,
  model: string,
): LocalModelStatus | undefined {
  if (!status) return undefined;
  if (model !== "" && status.model !== "" && status.model !== model) {
    return { state: "idle", progress: null, model, error: "" };
  }
  return status;
}

export function MemoryFields({
  idPrefix,
  draft,
  disabled = false,
  models,
  onChange,
  onPrepare,
}: MemoryFieldsProps) {
  const { t } = useI18n();
  const invalid = validateMemoryDraft(draft);
  const embedderStatus = statusForModel(models?.embedder, DEFAULT_EMBEDDING_MODEL);
  const rerankerStatus = statusForModel(models?.reranker, DEFAULT_RERANKER_MODEL);
  const rerankerMode = !draft.rerankerEnabled ? "off" : draft.rerankerProvider;

  function renderKeyControls(kind: "embedder" | "reranker", hasKey: boolean, clearKey: boolean) {
    const id =
      kind === "embedder" ? `${idPrefix}-memory-embedder-key` : `${idPrefix}-memory-reranker-key`;
    const value = kind === "embedder" ? draft.embedderApiKey : draft.rerankerApiKey;
    const placeholder = hasKey && !clearKey ? t("settings.sttApiKeyKeep") : "";
    const removed = kind === "embedder" ? draft.embedderClearKey : draft.rerankerClearKey;
    return (
      <div className="field">
        <label className="field-label field-label-icon" htmlFor={id}>
          <Icon name="key" size={14} />
          {t("settings.memoryApiKey")}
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
              onChange(
                kind === "embedder"
                  ? { embedderApiKey: event.target.value, embedderClearKey: false }
                  : { rerankerApiKey: event.target.value, rerankerClearKey: false },
              )
            }
          />
          {clearKey ? (
            <button
              type="button"
              className="btn btn-soft btn-sm"
              disabled={disabled}
              onClick={() =>
                onChange(kind === "embedder" ? { embedderClearKey: false } : { rerankerClearKey: false })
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
                onChange(
                  kind === "embedder"
                    ? { embedderClearKey: true, embedderApiKey: "" }
                    : { rerankerClearKey: true, rerankerApiKey: "" },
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
          ) : (
            <span className="chip is-muted">{t("settings.sttKeyOptional")}</span>
          )}
        </span>
      </div>
    );
  }

  function localModelField(kind: "embedder" | "reranker") {
    const model = kind === "embedder" ? DEFAULT_EMBEDDING_MODEL : DEFAULT_RERANKER_MODEL;
    const size = kind === "embedder" ? EMBEDDING_SIZE_LABEL : RERANKER_SIZE_LABEL;
    const id = `${idPrefix}-memory-${kind}-local-model`;
    return (
      <div className="field">
        <label className="field-label" htmlFor={id}>
          {t("settings.memoryLocalModel")}
        </label>
        <input id={id} className="input" readOnly value={model} />
        <span className="field-hint">{t("settings.memoryLocalHint", { size })}</span>
      </div>
    );
  }

  return (
    <>
      <div className="voice-section">
        <span className="field-label field-label-icon voice-heading">
          <Icon name="layers" size={14} />
          {t("settings.memoryEmbedding")}
        </span>
        <span className="field-hint">{t("settings.memoryEmbeddingHint")}</span>
        <Segmented
          name={`${idPrefix}-memory-embedder-provider`}
          label={t("settings.memoryProvider")}
          value={draft.embedderProvider}
          disabled={disabled}
          options={[
            { value: "local", label: t("settings.memoryProviderLocal") },
            { value: "http", label: t("settings.memoryProviderHttp") },
          ]}
          onChange={(value) =>
            onChange({ embedderProvider: value === "http" ? "http" : "local" })
          }
        />
        {draft.embedderProvider === "local" ? (
          <>
            <ModelStatusChip
              status={embedderStatus}
              onRetry={
                onPrepare
                  ? () => onPrepare({ embedderModel: DEFAULT_EMBEDDING_MODEL })
                  : undefined
              }
            />
            {localModelField("embedder")}
          </>
        ) : (
          <>
            <span className="field-hint">{t("settings.memoryHttpEmbedderHint")}</span>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-memory-embedder-url`}>
                {t("settings.memoryBaseUrl")}
              </label>
              <input
                id={`${idPrefix}-memory-embedder-url`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={MEMORY_BASE_URL_PLACEHOLDER}
                value={draft.embedderBaseUrl}
                disabled={disabled}
                onChange={(event) => onChange({ embedderBaseUrl: event.target.value })}
              />
            </div>
            {renderKeyControls("embedder", draft.embedderHasKey, draft.embedderClearKey)}
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-memory-embedder-model`}>
                {t("settings.memoryModel")}
              </label>
              <input
                id={`${idPrefix}-memory-embedder-model`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={EMBEDDING_MODEL_PLACEHOLDER}
                value={draft.embedderModel}
                disabled={disabled}
                onChange={(event) => onChange({ embedderModel: event.target.value })}
              />
            </div>
          </>
        )}
      </div>

      <div className="voice-section">
        <span className="field-label field-label-icon voice-heading">
          <Icon name="rank" size={14} />
          {t("settings.memoryReranker")}
        </span>
        <span className="field-hint">{t("settings.memoryRerankerHint")}</span>
        <Segmented
          name={`${idPrefix}-memory-reranker-provider`}
          label={t("settings.memoryProvider")}
          value={rerankerMode}
          disabled={disabled}
          options={[
            { value: "local", label: t("settings.memoryProviderLocal") },
            { value: "http", label: t("settings.memoryProviderHttp") },
            { value: "off", label: t("settings.memoryProviderOff") },
          ]}
          onChange={(value) =>
            onChange(
              value === "off"
                ? { rerankerEnabled: false }
                : {
                    rerankerEnabled: true,
                    rerankerProvider: value === "http" ? "http" : "local",
                  },
            )
          }
        />
        {!draft.rerankerEnabled ? (
          <span className="field-hint">{t("settings.memoryRerankerOffHint")}</span>
        ) : draft.rerankerProvider === "local" ? (
          <>
            <ModelStatusChip
              status={rerankerStatus}
              onRetry={
                onPrepare
                  ? () => onPrepare({ rerankerModel: DEFAULT_RERANKER_MODEL })
                  : undefined
              }
            />
            {localModelField("reranker")}
          </>
        ) : (
          <>
            <span className="field-hint">{t("settings.memoryHttpRerankerHint")}</span>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-memory-reranker-url`}>
                {t("settings.memoryBaseUrl")}
              </label>
              <input
                id={`${idPrefix}-memory-reranker-url`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={MEMORY_BASE_URL_PLACEHOLDER}
                value={draft.rerankerBaseUrl}
                disabled={disabled}
                onChange={(event) => onChange({ rerankerBaseUrl: event.target.value })}
              />
            </div>
            {renderKeyControls("reranker", draft.rerankerHasKey, draft.rerankerClearKey)}
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-memory-reranker-model`}>
                {t("settings.memoryModel")}
              </label>
              <input
                id={`${idPrefix}-memory-reranker-model`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                placeholder={RERANKER_MODEL_PLACEHOLDER}
                value={draft.rerankerModel}
                disabled={disabled}
                onChange={(event) => onChange({ rerankerModel: event.target.value })}
              />
            </div>
          </>
        )}
      </div>

      {invalid ? (
        <span className="field-hint voice-validation" role="alert">
          {t(invalid)}
        </span>
      ) : null}
    </>
  );
}
