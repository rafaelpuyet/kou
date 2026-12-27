import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import type { ModelCatalog } from "../../api/models";
import { Icon } from "../Icon";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { ModelProfileRow } from "./model-profiles/ModelProfileRow";
import {
  emptyTarget,
  patchTarget,
  payloadFromRows,
  rowErrorKey,
  rowsFrom,
  signature,
  validationKey,
  type ProfileRow,
  type TargetRow,
} from "./model-profiles/rows";

function initialExpanded(rows: ProfileRow[]): Set<number> {
  const expanded = new Set<number>();
  if (rows.length === 1 && rows[0]?.id === "default") expanded.add(rows[0].key);
  for (const row of rows) {
    if (
      row.id === "default" &&
      (row.primary.provider.trim() === "" || row.primary.model.trim() === "")
    ) {
      expanded.add(row.key);
    }
  }
  return expanded;
}

export function ModelProfilesManager({
  activeId,
  onDirtyChange,
}: {
  activeId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [rows, setRows] = useState<ProfileRow[]>([]);
  const [savedRows, setSavedRows] = useState<ProfileRow[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Set<number>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadKey, setLoadKey] = useState(0);
  const idRef = useRef(0);
  const nextId = () => ++idRef.current;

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
        if (typeof api.modelProfiles !== "function") {
          if (!cancelled) {
            setUnavailable(true);
            setRows([]);
            setSavedRows([]);
            setExpandedKeys(new Set());
          }
          return;
        }
        const catalogPromise =
          typeof api.models === "function"
            ? Promise.resolve()
                .then(() => api.models())
                .catch(() => null)
            : Promise.resolve(null);
        const [profiles, models] = await Promise.all([api.modelProfiles(), catalogPromise]);
        if (cancelled) return;
        setCatalog(models && models.providers.length > 0 ? models : null);
        if (profiles === null) {
          setUnavailable(true);
          setRows([]);
          setSavedRows([]);
          setExpandedKeys(new Set());
        } else {
          const next = rowsFrom(profiles, nextId);
          setRows(next);
          setSavedRows(next);
          setExpandedKeys(initialExpanded(next));
        }
      } catch {
        if (!cancelled) {
          setLoadFailed(true);
          setCatalog(null);
          setRows([]);
          setSavedRows([]);
          setExpandedKeys(new Set());
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, loadKey]);

  const invalid = validationKey(rows);
  const dirty = signature(rows) !== signature(savedRows);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(
    () => () => {
      onDirtyChange?.(false);
    },
    [onDirtyChange],
  );

  useEffect(() => {
    if (invalid === null) return;
    setExpandedKeys((current) => {
      const next = new Set(current);
      let changed = false;
      for (const row of rows) {
        if (rowErrorKey(row, rows) !== null && !next.has(row.key)) {
          next.add(row.key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [invalid, rows]);

  function clearError() {
    setSaveError(null);
  }

  function toggleRow(key: number) {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function updateRow(key: number, patch: Partial<Omit<ProfileRow, "key">>) {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    clearError();
  }

  function updateTarget(
    key: number,
    side: "primary" | "fallback",
    patch: Partial<TargetRow>,
  ) {
    setRows((current) =>
      current.map((row) =>
        row.key === key ? { ...row, [side]: patchTarget(row[side], patch) } : row,
      ),
    );
    clearError();
  }

  function addRow() {
    const key = nextId();
    setRows((current) => [
      ...current,
      { key, name: "", primary: emptyTarget(), fallback: emptyTarget() },
    ]);
    setExpandedKeys((current) => new Set(current).add(key));
    clearError();
  }

  function removeRow(key: number) {
    setRows((current) => current.filter((row) => row.id === "default" || row.key !== key));
    setExpandedKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    clearError();
  }

  function undo() {
    setRows(savedRows);
    clearError();
  }

  async function save() {
    if (saving || invalid !== null) return;
    setSaving(true);
    setSaveError(null);
    try {
      const api = await apiFor(activeId);
      const result = await api.setModelProfiles(payloadFromRows(rows));
      const next = rowsFrom(result, nextId);
      setRows(next);
      setSavedRows(next);
      toast(t("settings.modelProfilesSaved"), "success");
    } catch (caught) {
      const detail =
        caught instanceof ApiError && caught.message
          ? caught.message
          : t("settings.modelProfilesFailed");
      setSaveError(detail);
      toast(t("settings.modelProfilesFailed"), "error");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div id="settings-model-profiles" tabIndex={-1} className="settings-subsection">
        <span className="field-label voice-heading">{t("settings.modelProfiles")}</span>
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      </div>
    );
  }

  if (unavailable) {
    return (
      <div id="settings-model-profiles" tabIndex={-1} className="settings-subsection">
        <span className="field-label voice-heading">{t("settings.modelProfiles")}</span>
        <p className="empty-note">{t("settings.modelProfilesUnavailable")}</p>
      </div>
    );
  }

  return (
    <div id="settings-model-profiles" tabIndex={-1} className="settings-subsection">
      <span className="field-label voice-heading">{t("settings.modelProfiles")}</span>
      <p className="field-hint">{t("settings.modelProfilesHint")}</p>
      {loadFailed ? (
        <div className="notice-error" role="alert">
          <span>{t("settings.modelProfilesLoadError")}</span>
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
          {rows.length === 0 ? <p className="empty-note">{t("settings.modelProfilesEmpty")}</p> : null}
          {rows.length > 0 ? (
            <div className="model-profile-list">
              {rows.map((row) => (
                <ModelProfileRow
                  key={row.key}
                  row={row}
                  catalog={catalog}
                  expanded={expandedKeys.has(row.key)}
                  errorKey={rowErrorKey(row, rows)}
                  saving={saving}
                  onToggle={() => toggleRow(row.key)}
                  onChange={(patch) => updateRow(row.key, patch)}
                  onTargetChange={(side, patch) => updateTarget(row.key, side, patch)}
                  onRemove={() => removeRow(row.key)}
                />
              ))}
            </div>
          ) : null}
          {saveError ? (
            <p className="error-text" role="alert">
              {saveError}
            </p>
          ) : null}
          <div
            className={`settings-buttons settings-save model-profile-actions${dirty ? " is-dirty" : ""}`}
          >
            <button type="button" className="btn btn-soft btn-sm" disabled={saving} onClick={addRow}>
              <Icon name="plus" size={15} />
              <span>{t("settings.modelProfileAdd")}</span>
            </button>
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
                disabled={saving || !dirty || invalid !== null}
                onClick={() => void save()}
              >
                {saving ? <span className="spinner" aria-hidden="true" /> : null}
                {t("settings.modelProfilesSave")}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
