import { useEffect, useState } from "react";
import type { ServerSettings, UsageSnapshot } from "../../api/models";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { Segmented } from "./Segmented";
import { PlanUsage } from "./usage/PlanUsage";
import { UsageDays, UsageSplit } from "./usage/UsageBars";
import { UsageLead } from "./usage/UsageLead";
import { UsageModelDetail } from "./usage/UsageModelDetail";
import { type UsageModel, UsageTable } from "./usage/UsageTable";
import { compactNumber, previousTokens, totalTokens } from "./usage/usage";
import { ErrorState } from "../ErrorState";

type Period = "7" | "30" | "all";

export function UsageSettings({
  activeId,
  visible = true,
  telemetryEnabled,
  onTelemetryUpdated,
}: {
  activeId: string | null;
  /** Plans are only asked while this is on screen, since each answer starts its official app. */
  visible?: boolean;
  telemetryEnabled: boolean | null;
  onTelemetryUpdated: (settings: ServerSettings) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [period, setPeriod] = useState<Period>("7");
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null | undefined>(undefined);
  const [previous, setPrevious] = useState<number | null>(null);
  const [model, setModel] = useState<Pick<UsageModel, "provider" | "model"> | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [telemetryChecked, setTelemetryChecked] = useState(telemetryEnabled ?? true);
  const [savingTelemetry, setSavingTelemetry] = useState(false);

  useEffect(() => {
    if (telemetryEnabled !== null) setTelemetryChecked(telemetryEnabled);
  }, [telemetryEnabled]);

  useEffect(() => {
    let cancelled = false;
    if (!activeId) {
      setSnapshot(null);
      setLoading(false);
      setFailed(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setSnapshot(undefined);
    setPrevious(null);
    const days: 7 | 30 | 0 = period === "all" ? 0 : Number(period) as 7 | 30;
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const [result, history] = await Promise.all([api.usage(days), days > 0 ? api.usage(0).catch(() => null) : null]);
        if (cancelled) return;
        setSnapshot(result ?? null);
        setPrevious(result?.from && history ? previousTokens(history.byDay, result.from, days) : null);
        setFailed(null);
      } catch (caught) {
        if (cancelled) return;
        setFailed(caught);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, period, reloadKey]);

  async function toggleTelemetry() {
    if (!activeId || savingTelemetry || telemetryEnabled === null) return;
    const next = !telemetryChecked;
    setTelemetryChecked(next);
    setSavingTelemetry(true);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setSettings({ telemetry: { enabled: next } });
      setTelemetryChecked(updated.telemetry.enabled);
      onTelemetryUpdated(updated);
    } catch {
      setTelemetryChecked(!next);
      toast(t("settings.usageTelemetryFailed"), "error");
    } finally {
      setSavingTelemetry(false);
    }
  }

  const opened = model && snapshot?.byProviderModel.find((row) => row.provider === model.provider && row.model === model.model);
  const requests = snapshot?.totals.requests ?? 0;
  const failures = snapshot?.totals.failed ?? 0;
  const telemetryDisabled = activeId === null || telemetryEnabled === null || savingTelemetry;

  return (
    <div className="usage-settings">
      <h2 className="settings-section-title">{t("settings.sectionUsage")}</h2>
      {activeId && visible && <PlanUsage activeId={activeId} />}
      <div className="usage-head">
        <h3 className="settings-heading">{t("usage.spending")}</h3>
        <Segmented
          name="settings-usage-period"
          label={t("settings.usagePeriod")}
          value={period}
          options={[
            { value: "7", label: t("settings.usagePeriod7") },
            { value: "30", label: t("settings.usagePeriod30") },
            { value: "all", label: t("settings.usagePeriodAll") },
          ]}
          onChange={(value) => setPeriod(value as Period)}
        />
      </div>

      {!activeId ? (
        <p className="section-hint usage-state">{t("settings.usageOffline")}</p>
      ) : loading && snapshot === undefined ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : failed ? (
        <ErrorState title={t("settings.usageLoadFailed")} cause={failed} onRetry={() => setReloadKey((value) => value + 1)} />
      ) : snapshot === null || snapshot === undefined ? (
        <p className="section-hint usage-state">{t("settings.usageUnavailable")}</p>
      ) : (
        <div className="usage-panel">
          {requests === 0 ? (
            <p className="section-hint usage-empty">{t("settings.usageEmpty")}</p>
          ) : opened ? (
            <UsageModelDetail snapshot={snapshot} model={opened} onBack={() => setModel(null)} />
          ) : (
            <>
              <UsageLead snapshot={snapshot} previous={previous} days={Number(period)} />
              <p className="usage-total">
                <strong>{t("settings.usageTokens", { tokens: compactNumber(totalTokens(snapshot.totals), locale) })}</strong>
                {t("settings.usageSummary", { requests: requests.toLocaleString(locale), failed: failures.toLocaleString(locale) })}
              </p>
              <UsageSplit totals={snapshot.totals} />
              <UsageDays days={snapshot.byDay} />
              <UsageTable snapshot={snapshot} onModel={setModel} />
            </>
          )}
        </div>
      )}

      <p className="section-hint">{t("settings.usageScope")}</p>
      <div className="settings-switch-row usage-telemetry">
        <div className="settings-switch-text">
          <span id="settings-usage-telemetry-label" className="settings-switch-label">
            {t("settings.usageTelemetry")}
          </span>
          <span className="settings-switch-hint">{t("settings.usageTelemetryHint")}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={telemetryChecked}
          aria-labelledby="settings-usage-telemetry-label"
          className="switch"
          disabled={telemetryDisabled}
          onClick={() => void toggleTelemetry()}
        />
      </div>
    </div>
  );
}
