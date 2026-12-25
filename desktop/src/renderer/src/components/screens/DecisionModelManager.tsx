import { useEffect, useMemo, useState } from "react";
import { ApiError } from "../../api/client";
import type { DecisionModel, ModelCatalog } from "../../api/models";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { ModelPicker } from "./model-fields/picker";
import { buildDecisionOptions } from "./model-fields/types";

const EMPTY: DecisionModel = { provider: "", model: "" };

function trimmed(model: DecisionModel): DecisionModel {
  return { provider: model.provider.trim(), model: model.model.trim() };
}

export function DecisionModelManager({
  activeId,
  onDirtyChange,
}: {
  activeId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [decision, setDecision] = useState<DecisionModel>(EMPTY);
  const [saved, setSaved] = useState<DecisionModel>(EMPTY);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [manual, setManual] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadKey, setLoadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    setSaveError(null);
    setUnavailable(false);
    setCatalog(null);
    void (async () => {
      try {
        const api = await apiFor(activeId);
        if (typeof api.decisionModel !== "function") {
          if (!cancelled) {
            setUnavailable(true);
            setDecision(EMPTY);
            setSaved(EMPTY);
          }
          return;
        }
        const catalogPromise =
          typeof api.models === "function"
            ? Promise.resolve()
                .then(() => api.models())
                .catch(() => null)
            : Promise.resolve(null);
        const [model, models] = await Promise.all([api.decisionModel(), catalogPromise]);
        if (cancelled) return;
        const nextCatalog = models && models.providers.length > 0 ? models : null;
        setCatalog(nextCatalog);
        if (model === null) {
          setUnavailable(true);
          setDecision(EMPTY);
          setSaved(EMPTY);
          return;
        }
        const next = trimmed(model);
        setDecision(next);
        setSaved(next);
        setManual(!nextCatalog || buildDecisionOptions(nextCatalog).length === 0);
      } catch {
        if (!cancelled) {
          setLoadFailed(true);
          setDecision(EMPTY);
          setSaved(EMPTY);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, loadKey]);

  const options = useMemo(
    () =>
      catalog
        ? buildDecisionOptions(catalog)
        : [],
    [catalog],
  );
  const dirty =
    decision.provider.trim() !== saved.provider.trim() ||
    decision.model.trim() !== saved.model.trim();
  const incomplete =
    (decision.provider.trim() === "") !== (decision.model.trim() === "");
  const pickerValue =
    decision.provider.trim() !== "" && decision.model.trim() !== ""
      ? `${decision.provider.trim()}/${decision.model.trim()}`
      : "";

  useEffect(() => {
    onDirtyChange?.(!loading && !unavailable && !loadFailed && dirty);
  }, [dirty, loading, unavailable, loadFailed, onDirtyChange]);

  useEffect(
    () => () => {
      onDirtyChange?.(false);
    },
    [onDirtyChange],
  );

  function update(patch: Partial<DecisionModel>) {
    setDecision((current) => ({ ...current, ...patch }));
    setSaveError(null);
  }

  function chooseOption(value: string) {
    if (value === "") {
      setDecision(EMPTY);
      setSaveError(null);
      return;
    }
    const option = options.find((item) => item.id === value);
    if (option) {
      setDecision({ provider: option.provider, model: option.label });
      setSaveError(null);
      return;
    }
    const slash = value.indexOf("/");
    if (slash > 0) {
      setDecision({
        provider: value.slice(0, slash).trim(),
        model: value.slice(slash + 1).trim(),
      });
    } else {
      setDecision((current) => ({ ...current, model: value.trim() }));
    }
    setSaveError(null);
  }

  function undo() {
    setDecision(saved);
    setSaveError(null);
  }

  async function save() {
    if (saving || incomplete) return;
    setSaving(true);
    setSaveError(null);
    try {
      const api = await apiFor(activeId);
      const result = trimmed(await api.setDecisionModel(trimmed(decision)));
      setDecision(result);
      setSaved(result);
      toast(t("settings.decisionModelSaved"), "success");
    } catch (caught) {
      const detail =
        caught instanceof ApiError && caught.message
          ? caught.message
          : t("settings.decisionModelFailed");
      setSaveError(detail);
      toast(t("settings.decisionModelFailed"), "error");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div id="settings-decision-model" tabIndex={-1} className="settings-subsection">
        <span className="field-label voice-heading">{t("settings.decisionModel")}</span>
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      </div>
    );
  }

  if (unavailable) {
    return (
      <div id="settings-decision-model" tabIndex={-1} className="settings-subsection">
        <span className="field-label voice-heading">{t("settings.decisionModel")}</span>
        <p className="empty-note">{t("settings.decisionModelUnavailable")}</p>
      </div>
    );
  }

  return (
    <div id="settings-decision-model" tabIndex={-1} className="settings-subsection">
      <span className="field-label voice-heading">{t("settings.decisionModel")}</span>
      <p className="field-hint">{t("settings.decisionModelHint")}</p>
      {loadFailed ? (
        <div className="notice-error" role="alert">
          <span>{t("settings.decisionModelLoadError")}</span>
          <button
            type="button"
            className="btn btn-soft btn-sm"
            onClick={() => setLoadKey((key) => key + 1)}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : (
        <>
          {!manual && catalog ? (
            <div className="model-profile-picker-row">
              <ModelPicker
                id="settings-decision-model-picker"
                labelledBy="settings-decision-model"
                triggerIcon="cpu"
                value={pickerValue}
                catalog={catalog}
                options={options}
                placeholder={t("settings.decisionModelPlaceholder")}
                disabled={saving}
                allowEmpty
                onChange={chooseOption}
              />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={saving}
                onClick={() => setManual(true)}
              >
                {t("settings.modelProfileCustomToggle")}
              </button>
            </div>
          ) : (
            <>
              <div className="model-profile-grid-2">
                <div className="field">
                  <label className="field-label" htmlFor="settings-decision-model-provider">
                    {t("settings.modelProfileProvider")}
                  </label>
                  <input
                    id="settings-decision-model-provider"
                    className="input"
                    autoComplete="off"
                    spellCheck={false}
                    value={decision.provider}
                    disabled={saving}
                    onChange={(event) => update({ provider: event.target.value })}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="settings-decision-model-model">
                    {t("settings.modelProfileModel")}
                  </label>
                  <input
                    id="settings-decision-model-model"
                    className="input"
                    autoComplete="off"
                    spellCheck={false}
                    value={decision.model}
                    disabled={saving}
                    onChange={(event) => update({ model: event.target.value })}
                  />
                </div>
              </div>
              {options.length > 0 ? (
                <div className="model-profile-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={saving}
                    onClick={() => setManual(false)}
                  >
                    {t("settings.modelProfileCatalogToggle")}
                  </button>
                </div>
              ) : null}
            </>
          )}
          {incomplete ? (
            <p className="error-text" role="alert">
              {t("settings.decisionModelIncomplete")}
            </p>
          ) : null}
          {saveError ? (
            <p className="error-text" role="alert">
              {saveError}
            </p>
          ) : null}
          <div
            className={`settings-buttons settings-save model-profile-actions${dirty ? " is-dirty" : ""}`}
          >
            <div className="model-profile-footer-actions">
              {dirty ? (
                <>
                  <span role="status">{t("settings.unsaved")}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={saving}
                    onClick={undo}
                  >
                    {t("settings.revert")}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving || !dirty || incomplete}
                onClick={() => void save()}
              >
                {saving ? <span className="spinner" aria-hidden="true" /> : null}
                {t("settings.decisionModelSave")}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
