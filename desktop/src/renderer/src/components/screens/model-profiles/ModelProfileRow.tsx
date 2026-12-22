import { useEffect, useState } from "react";
import type { ModelCatalog } from "../../../api/models";
import type { MessageKey } from "../../../i18n";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { ModelPicker } from "../model-fields/picker";
import {
  REASONING_LEVELS,
  catalogModelValue,
  reasoningLabel,
  splitCatalogChoice,
  targetSummary,
  type ProfileRow,
  type TargetRow,
} from "./rows";

const DEFAULT_ID = "default";

function targetPresent(target: TargetRow): boolean {
  return target.provider.trim() !== "" || target.model.trim() !== "";
}

function TargetFields({
  side,
  target,
  rowKey,
  catalog,
  hasCatalog,
  manual,
  onManual,
  saving,
  fallback,
  exclude,
  otherPrimaryProvider,
  onTargetChange,
}: {
  side: "primary" | "fallback";
  target: TargetRow;
  rowKey: number;
  catalog: ModelCatalog | null;
  hasCatalog: boolean;
  manual: boolean;
  onManual: (manual: boolean) => void;
  saving: boolean;
  fallback: boolean;
  exclude?: string;
  otherPrimaryProvider: string;
  onTargetChange: (side: "primary" | "fallback", patch: Partial<TargetRow>) => void;
}) {
  const { t } = useI18n();
  const prefix = `model-profile-${side}-${rowKey}`;
  const labels = fallback
    ? {
        provider: t("settings.modelProfileFallbackProvider"),
        model: t("settings.modelProfileFallbackModel"),
        reasoning: t("settings.modelProfileFallbackReasoning"),
        context: t("settings.modelProfileFallbackContextWindow"),
      }
    : {
        provider: t("settings.modelProfileProvider"),
        model: t("settings.modelProfileModel"),
        reasoning: t("settings.modelProfileReasoning"),
        context: t("settings.modelProfileContextWindow"),
      };
  const usePicker = hasCatalog && catalog !== null && !manual;

  function changeFromPicker(value: string) {
    if (value === "" && fallback) {
      onTargetChange(side, {
        provider: "",
        model: "",
        reasoning: "provider-default",
        contextWindow: "",
      });
      return;
    }
    onTargetChange(
      side,
      splitCatalogChoice(value, catalog, fallback ? otherPrimaryProvider : ""),
    );
  }

  return (
    <>
      {usePicker ? (
        <div className="model-profile-picker-row">
          <ModelPicker
            id={`${prefix}-picker`}
            labelledBy={`${prefix}-legend`}
            triggerIcon={fallback ? "layers" : "cpu"}
            value={catalogModelValue(target, catalog)}
            catalog={catalog}
            placeholder={
              fallback
                ? t("settings.fallbackPlaceholder")
                : t("settings.modelProfileSelectModel")
            }
            disabled={saving}
            allowEmpty={fallback}
            exclude={fallback ? exclude : undefined}
            onChange={changeFromPicker}
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={saving}
            onClick={() => onManual(true)}
          >
            {t("settings.modelProfileCustomToggle")}
          </button>
        </div>
      ) : (
        <>
          <div className="model-profile-grid-2">
            <div className="field">
              <label className="field-label" htmlFor={`${prefix}-provider`}>
                {labels.provider}
              </label>
              <input
                id={`${prefix}-provider`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                value={target.provider}
                disabled={saving}
                onChange={(event) => onTargetChange(side, { provider: event.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${prefix}-model`}>
                {labels.model}
              </label>
              <input
                id={`${prefix}-model`}
                className="input"
                autoComplete="off"
                spellCheck={false}
                value={target.model}
                disabled={saving}
                onChange={(event) => onTargetChange(side, { model: event.target.value })}
              />
            </div>
          </div>
          {hasCatalog ? (
            <div className="model-profile-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={saving}
                onClick={() => onManual(false)}
              >
                {t("settings.modelProfileCatalogToggle")}
              </button>
            </div>
          ) : null}
        </>
      )}
      <div className="model-profile-grid-2">
        <div className="field">
          <label className="field-label" htmlFor={`${prefix}-reasoning`}>
            {labels.reasoning}
          </label>
          <select
            id={`${prefix}-reasoning`}
            className="input"
            value={target.reasoning}
            disabled={saving}
            onChange={(event) => onTargetChange(side, { reasoning: event.target.value })}
          >
            {REASONING_LEVELS.map((level) => (
              <option key={level} value={level}>
                {reasoningLabel(level, t)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${prefix}-context`}>
            {labels.context}
          </label>
          <input
            id={`${prefix}-context`}
            className="input"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("settings.modelProfileContextAuto")}
            value={target.contextWindow}
            disabled={saving}
            onChange={(event) =>
              onTargetChange(side, { contextWindow: event.target.value })
            }
          />
          <span className="field-hint">{t("settings.modelProfileContextHint")}</span>
        </div>
      </div>
    </>
  );
}

export function ModelProfileRow({
  row,
  catalog,
  expanded,
  errorKey,
  saving,
  onToggle,
  onChange,
  onTargetChange,
  onRemove,
}: {
  row: ProfileRow;
  catalog: ModelCatalog | null;
  expanded: boolean;
  errorKey: MessageKey | null;
  saving: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<Omit<ProfileRow, "key">>) => void;
  onTargetChange: (side: "primary" | "fallback", patch: Partial<TargetRow>) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const hasCatalog = Boolean(catalog && catalog.providers.length > 0);
  const [manualPrimary, setManualPrimary] = useState(false);
  const [manualFallback, setManualFallback] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(() => targetPresent(row.fallback));

  useEffect(() => {
    if (targetPresent(row.fallback)) setFallbackOpen(true);
  }, [row.fallback]);

  function removeFallback() {
    onTargetChange("fallback", {
      provider: "",
      model: "",
      reasoning: "provider-default",
      contextWindow: "",
    });
    setFallbackOpen(false);
  }

  const summary = targetSummary(row.primary);
  const fallbackSummary = targetSummary(row.fallback);
  const meta = [
    summary || t("settings.modelProfileNotConfigured"),
    row.primary.reasoning !== "provider-default"
      ? reasoningLabel(row.primary.reasoning, t)
      : "",
    fallbackSummary
      ? t("settings.modelProfileFallbackSummary", { target: fallbackSummary })
      : t("settings.modelProfileNoFallback"),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className={`model-profile-row${expanded ? " is-expanded" : ""}${errorKey ? " is-invalid" : ""}`}
    >
      <div className="model-profile-summary">
        <button
          type="button"
          className="model-profile-toggle"
          aria-expanded={expanded}
          aria-controls={`model-profile-body-${row.key}`}
          onClick={onToggle}
        >
          {row.primary.provider.trim() !== "" ? (
            <ProviderLogo provider={row.primary.provider.trim()} size={20} />
          ) : null}
          <span className="model-profile-summary-main">
            <span className="model-profile-summary-title">
              <span className="model-profile-name">
                {row.name.trim() || t("settings.modelProfileName")}
              </span>
              {row.id === DEFAULT_ID ? (
                <span className="model-profile-badge">
                  {t("settings.modelProfileDefaultBadge")}
                </span>
              ) : null}
            </span>
            <span className="model-profile-summary-meta">{meta}</span>
          </span>
          <Icon name="chevronDown" size={16} />
        </button>
        {row.id !== DEFAULT_ID ? (
          <div className="model-profile-summary-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm model-profile-remove"
              aria-label={t("settings.modelProfileRemove", {
                name: row.name.trim() || t("settings.modelProfileName"),
              })}
              disabled={saving}
              onClick={onRemove}
            >
              <Icon name="trash" size={15} />
            </button>
          </div>
        ) : null}
      </div>
      {expanded ? (
        <div className="model-profile-body" id={`model-profile-body-${row.key}`}>
          <div className="field">
            <label className="field-label" htmlFor={`model-profile-name-${row.key}`}>
              {t("settings.modelProfileName")}
            </label>
            <input
              id={`model-profile-name-${row.key}`}
              className="input"
              autoComplete="off"
              spellCheck={false}
              value={row.name}
              disabled={saving}
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </div>
          <fieldset className="model-profile-target">
            <legend className="field-label" id={`model-profile-primary-${row.key}-legend`}>
              {t("settings.modelProfilePrimary")}
            </legend>
            <TargetFields
              side="primary"
              target={row.primary}
              rowKey={row.key}
              catalog={catalog}
              hasCatalog={hasCatalog}
              manual={manualPrimary}
              onManual={setManualPrimary}
              saving={saving}
              fallback={false}
              otherPrimaryProvider={row.primary.provider.trim()}
              onTargetChange={onTargetChange}
            />
          </fieldset>
          <fieldset className="model-profile-target model-profile-fallback">
            <div className="model-profile-target-head">
              <legend className="field-label" id={`model-profile-fallback-${row.key}-legend`}>
                {t("settings.modelProfileFallback")}
              </legend>
              {fallbackOpen ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={saving}
                  onClick={removeFallback}
                >
                  {t("settings.modelProfileFallbackRemove")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={saving}
                  onClick={() => setFallbackOpen(true)}
                >
                  {t("settings.modelProfileFallbackAdd")}
                </button>
              )}
            </div>
            {fallbackOpen ? (
              <TargetFields
                side="fallback"
                target={row.fallback}
                rowKey={row.key}
                catalog={catalog}
                hasCatalog={hasCatalog}
                manual={manualFallback}
                onManual={setManualFallback}
                saving={saving}
                fallback
                exclude={catalogModelValue(row.primary, catalog)}
                otherPrimaryProvider={row.primary.provider.trim()}
                onTargetChange={onTargetChange}
              />
            ) : null}
          </fieldset>
          {errorKey !== null ? (
            <p className="model-profile-error" role="alert">
              {t(errorKey)}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
