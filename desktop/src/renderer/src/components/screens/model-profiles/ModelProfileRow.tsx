import { useState } from "react";
import type { ModelCatalog, ModelProvider } from "../../../api/models";
import type { MessageKey } from "../../../i18n";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { goneProviderText } from "../helpers";
import { TargetPicker } from "../model-fields/TargetPicker";
import { bareModel, providerOptions } from "../model-fields/types";
import { emptyTarget, reasoningLabel, targetLevels, targetSummary, type ProfileRow, type TargetRow } from "./rows";

const DEFAULT_ID = "default";

function targetPresent(target: TargetRow): boolean {
  return target.provider.trim() !== "" || target.model.trim() !== "";
}

function TargetFields({
  idPrefix,
  target,
  catalog,
  providers,
  loaded,
  saving,
  exclude,
  onChange,
  onAddModel,
}: {
  idPrefix: string;
  target: TargetRow;
  catalog: ModelCatalog | null;
  providers: ModelProvider[];
  loaded: boolean;
  saving: boolean;
  exclude?: string;
  onChange: (patch: Partial<TargetRow>) => void;
  onAddModel: (target: { provider: string; model: string }) => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <>
      <TargetPicker
        idPrefix={idPrefix}
        providers={providers}
        target={target}
        optionsOf={providerOptions}
        exclude={exclude}
        loaded={loaded}
        disabled={saving}
        // The levels belong to the model: another one starts with its own.
        onChange={(next) => onChange({ ...next, reasoning: "provider-default" })}
        onAdd={onAddModel}
      />
      {target.model && (
        <div className="field target-reasoning">
          <label className="field-label" htmlFor={`${idPrefix}-reasoning`}>{t("settings.reasoning")}</label>
          <select
            id={`${idPrefix}-reasoning`}
            className="input"
            value={target.reasoning}
            disabled={saving}
            onChange={(event) => onChange({ reasoning: event.target.value })}
          >
            {targetLevels(target, catalog).map((level) => (
              <option key={level} value={level}>{reasoningLabel(level, t)}</option>
            ))}
          </select>
        </div>
      )}
    </>
  );
}

export function ModelProfileRow({
  row,
  catalog,
  providers,
  loaded,
  expanded,
  errorKey,
  saving,
  onToggle,
  onChange,
  onTargetChange,
  onAddModel,
  onRemove,
}: {
  row: ProfileRow;
  catalog: ModelCatalog | null;
  providers: ModelProvider[];
  loaded: boolean;
  expanded: boolean;
  errorKey: MessageKey | null;
  saving: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<Omit<ProfileRow, "key">>) => void;
  onTargetChange: (side: "primary" | "fallback", patch: Partial<TargetRow>) => void;
  onAddModel: (target: { provider: string; model: string }) => Promise<void>;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const fallbackOpen = adding || targetPresent(row.fallback);
  const only = providers.length === 1 ? providers[0]?.name : undefined;
  const incomplete = errorKey !== null && errorKey !== "settings.modelProfileDuplicate";
  const fields = { catalog, providers, loaded, saving, onAddModel };

  function setFallback(open: boolean) {
    setAdding(open);
    onTargetChange("fallback", { ...emptyTarget(), ...(open && only ? { provider: only } : {}) });
  }

  const summary = targetSummary(row.primary, providers);
  const fallbackSummary = targetSummary(row.fallback, providers);
  const missing = (target: TargetRow) =>
    loaded && target.provider !== "" && !providers.some((item) => item.name === target.provider);
  const gone = expanded ? undefined : [row.primary, row.fallback].find(missing);
  const meta = gone ? goneProviderText(gone.provider, t) : [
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
      className={`model-profile-row${expanded ? " is-expanded" : ""}${errorKey && !incomplete ? " is-invalid" : ""}`}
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
            <ProviderLogo provider={row.primary.provider.trim()} size={32} />
          ) : null}
          <span className="model-profile-summary-main">
            <span className="model-profile-summary-title">
              <span className="model-profile-name">
                {row.name.trim() || t("settings.modelProfileNew")}
              </span>
            </span>
            <span className="model-profile-summary-meta">{meta}</span>
          </span>
          {row.id === DEFAULT_ID ? (
            <span className="model-profile-badge">
              {t("settings.modelProfileDefaultBadge")}
            </span>
          ) : null}
          <Icon name="chevronDown" size={16} />
        </button>
        {row.id !== DEFAULT_ID ? (
          <div className="model-profile-summary-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm model-profile-remove"
              aria-label={t("settings.modelProfileRemove", {
                name: row.name.trim() || t("settings.modelProfileNew"),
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
              maxLength={64}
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
            <legend className="field-label">
              {t("settings.modelProfilePrimary")}
            </legend>
            <TargetFields
              {...fields}
              idPrefix={`model-profile-primary-${row.key}`}
              target={row.primary}
              onChange={(patch) => onTargetChange("primary", patch)}
            />
          </fieldset>
          <fieldset
            className="model-profile-target model-profile-fallback"
            aria-labelledby={`model-profile-fallback-${row.key}-title`}
          >
            <div className="model-profile-target-head">
              <span className="field-label" id={`model-profile-fallback-${row.key}-title`}>
                {t("settings.modelProfileFallback")}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={saving}
                onClick={() => setFallback(!fallbackOpen)}
              >
                {t(fallbackOpen ? "settings.modelProfileFallbackRemove" : "settings.modelProfileFallbackAdd")}
              </button>
            </div>
            {fallbackOpen ? (
              <TargetFields
                {...fields}
                idPrefix={`model-profile-fallback-${row.key}`}
                target={row.fallback}
                exclude={
                  row.fallback.provider === row.primary.provider
                    ? bareModel(row.primary.provider, row.primary.model)
                    : undefined
                }
                onChange={(patch) => onTargetChange("fallback", patch)}
              />
            ) : null}
          </fieldset>
          {errorKey !== null ? (
            <p className={incomplete ? "field-hint" : "model-profile-error"} role={incomplete ? "status" : "alert"}>
              {t(errorKey)}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
