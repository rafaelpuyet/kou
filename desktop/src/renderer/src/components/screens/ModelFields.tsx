import { useI18n } from "../../i18n";
import { Icon } from "../Icon";
import { ModelPicker } from "./model-fields/picker";
import { ReasoningField } from "./model-fields/reasoning";
import { modelLevels } from "./helpers";
import type { ModelFieldsProps } from "./model-fields/types";

export function ModelFields({
  idPrefix,
  catalog,
  model,
  reasoning,
  fallback,
  fallbackReasoning,
  onModel,
  onReasoning,
  onFallback,
  onFallbackReasoning,
  disabled = false,
}: ModelFieldsProps) {
  const { t } = useI18n();
  const hasProviders = Boolean(catalog && catalog.providers.length > 0);
  const levels = catalog?.levels ?? [];
  const modelId = `${idPrefix}-model`;
  const reasoningId = `${idPrefix}-reasoning`;
  const fallbackId = `${idPrefix}-fallback`;
  const modelLabelId = `${idPrefix}-model-label`;
  const reasoningLabelId = `${idPrefix}-reasoning-label`;
  const fallbackLabelId = `${idPrefix}-fallback-label`;

  return (
    <>
      {onModel && <div className="field">
        <span className="field-label field-label-icon" id={modelLabelId}>
          <Icon name="cpu" size={14} />
          {t("settings.model")}
        </span>
        {hasProviders && catalog ? (
          <ModelPicker
            id={modelId}
            labelledBy={modelLabelId}
            triggerIcon="cpu"
            value={model}
            catalog={catalog}
            placeholder={t("settings.modelPlaceholder")}
            disabled={disabled}
            onChange={(next) => {
              onModel?.(next);
              if (fallback === next) onFallback("");
            }}
          />
        ) : (
          <div className="input-with-icon">
            <Icon name="cpu" size={16} />
            <input
              id={modelId}
              className="input"
              value={model}
              disabled={disabled}
              aria-labelledby={modelLabelId}
              placeholder={t("settings.modelPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                const next = event.target.value;
                onModel?.(next);
                if (fallback === next) onFallback("");
              }}
            />
          </div>
        )}
      </div>}

      <ReasoningField
        id={reasoningId}
        labelId={reasoningLabelId}
        label={t("settings.reasoning")}
        levels={modelLevels(catalog, model) ?? levels}
        value={reasoning}
        placeholder={t("settings.reasoningPlaceholder")}
        disabled={disabled}
        onChange={onReasoning}
      />

      <div className="field">
        <span className="field-label field-label-icon" id={fallbackLabelId}>
          <Icon name="sliders" size={14} />
          {t("settings.fallback")}
        </span>
        {hasProviders && catalog ? (
          <ModelPicker
            id={fallbackId}
            labelledBy={fallbackLabelId}
            triggerIcon="layers"
            value={fallback}
            catalog={catalog}
            placeholder={t("settings.fallbackPlaceholder")}
            disabled={disabled}
            allowEmpty
            exclude={model}
            onChange={(next) => onFallback(next.trim() === model.trim() ? "" : next)}
          />
        ) : (
          <div className="input-with-icon">
            <Icon name="sliders" size={16} />
            <input
              id={fallbackId}
              className="input"
              value={fallback}
              disabled={disabled}
              aria-labelledby={fallbackLabelId}
              placeholder={t("settings.fallbackPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                const next = event.target.value;
                onFallback(next.trim() === model.trim() ? "" : next);
              }}
            />
          </div>
        )}
      </div>

      {fallback.trim() !== "" && fallbackReasoning !== undefined && onFallbackReasoning !== undefined ? (
        <ReasoningField
          id={`${idPrefix}-fallback-reasoning`}
          labelId={`${idPrefix}-fallback-reasoning-label`}
          label={t("settings.fallbackReasoning")}
          levels={modelLevels(catalog, fallback) ?? levels}
          value={fallbackReasoning}
          placeholder={t("settings.reasoningPlaceholder")}
          disabled={disabled}
          onChange={onFallbackReasoning}
        />
      ) : null}
    </>
  );
}
