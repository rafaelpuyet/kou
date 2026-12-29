import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import type { DecisionModel } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { apiFor } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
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
} from "./rows";

const NO_DECISION: DecisionModel = { provider: "", model: "" };

/** The profiles and the decision model as the person edits them, saved together. */
export function useModelProfiles(activeId: string, onDirtyChange?: (dirty: boolean) => void) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [rows, setRows] = useState<ProfileRow[]>([]);
  const [savedRows, setSavedRows] = useState<ProfileRow[]>([]);
  /** `null` when this instance has none. */
  const [decision, setDecision] = useState<DecisionModel | null>(null);
  const [savedDecision, setSavedDecision] = useState<DecisionModel | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "failed">("loading");
  const [failure, setFailure] = useState<unknown>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadKey, setLoadKey] = useState(0);
  const idRef = useRef(0);
  const nextId = () => ++idRef.current;

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setSaveError(null);
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const [profiles, model] = await Promise.all([
          typeof api.modelProfiles === "function" ? api.modelProfiles() : null,
          typeof api.decisionModel === "function" ? api.decisionModel() : null,
        ]);
        if (cancelled) return;
        const next = rowsFrom(profiles ?? [], nextId);
        setRows(next);
        setSavedRows(next);
        setDecision(model);
        setSavedDecision(model);
        setExpanded(new Set(next.filter((row) => row.id === "default" && (next.length === 1 || !row.primary.model)).map((row) => row.key)));
        setStatus(profiles === null ? "unavailable" : "ready");
      } catch (caught) {
        if (cancelled) return;
        setFailure(caught);
        setStatus("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, loadKey]);

  const profilesDirty = signature(rows) !== signature(savedRows);
  const decisionDirty = decision?.provider !== savedDecision?.provider || decision?.model !== savedDecision?.model;
  const dirty = status === "ready" && (profilesDirty || decisionDirty);
  const invalid = validationKey(rows) ?? (decision?.provider && !decision.model ? "settings.decisionModelIncomplete" : null);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // What stops the save is never folded away.
  useEffect(() => {
    const wrong = rows.filter((row) => rowErrorKey(row, rows) !== null).map((row) => row.key);
    setExpanded((current) => (wrong.every((key) => current.has(key)) ? current : new Set([...current, ...wrong])));
  }, [rows]);

  function edit(change: (rows: ProfileRow[]) => ProfileRow[]) {
    setRows(change);
    setSaveError(null);
  }

  function toggle(key: number) {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  function add(provider: string) {
    const target = { ...emptyTarget(), provider };
    edit((current) => [...current, { key: nextId(), name: "", primary: target, fallback: emptyTarget() }]);
  }

  async function save() {
    if (saving || invalid !== null) return;
    setSaving(true);
    setSaveError(null);
    try {
      const api = await apiFor(activeId);
      if (profilesDirty) {
        const next = rowsFrom(await api.setModelProfiles(payloadFromRows(rows)), nextId);
        const open = rows.flatMap((row, index) => (expanded.has(row.key) ? (next[index]?.key ?? []) : []));
        setRows(next);
        setSavedRows(next);
        setExpanded(new Set(open));
      }
      if (decisionDirty && decision) {
        const model = await api.setDecisionModel(decision);
        setDecision(model);
        setSavedDecision(model);
      }
      toast(t("settings.modelProfilesSaved"), "success");
    } catch (caught) {
      const failed = t("settings.modelProfilesFailed");
      setSaveError(caught instanceof ApiError && caught.message ? caught.message : failed);
      toast(failed, "error");
    } finally {
      setSaving(false);
    }
  }

  return {
    rows, decision, expanded, status, failure, saveError, saving, dirty, invalid, toggle, add, save,
    retry: () => setLoadKey((key) => key + 1),
    change: (key: number, patch: Partial<Omit<ProfileRow, "key">>) =>
      edit((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row))),
    changeTarget: (key: number, side: "primary" | "fallback", patch: Partial<TargetRow>) =>
      edit((current) => current.map((row) => (row.key === key ? { ...row, [side]: patchTarget(row[side], patch) } : row))),
    remove: (key: number) => edit((current) => current.filter((row) => row.id === "default" || row.key !== key)),
    changeDecision: (next: DecisionModel) => {
      setDecision(next.provider ? next : NO_DECISION);
      setSaveError(null);
    },
    undo: () => {
      edit(() => savedRows);
      setDecision(savedDecision);
    },
  };
}
