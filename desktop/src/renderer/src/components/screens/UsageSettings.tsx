import { useEffect, useState } from "react";
import type { ServerSettings, UsageSnapshot, UsageTotals } from "../../api/models";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { providerName } from "./helpers";
import { Segmented } from "./Segmented";

type Period = "7" | "30" | "all";

function compact(value: number, locale: string): string {
  const rounded = Math.max(0, Math.round(value));
  if (rounded < 1000) return rounded.toLocaleString(locale === "es" ? "es" : "en");
  const units: Array<[number, string]> = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1_000, "k"],
  ];
  for (const [size, suffix] of units) {
    if (rounded < size) continue;
    const scaled = rounded / size;
    const text = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1).replace(/\.0$/, "");
    return `${text.replace(".", locale === "es" ? "," : ".")}${suffix}`;
  }
  return String(rounded);
}

function count(value: number, locale: string): string {
  return Math.max(0, Math.round(value)).toLocaleString(locale === "es" ? "es" : "en");
}

function totalTokens(totals: UsageTotals): number {
  return totals.inputTokens + totals.outputTokens;
}

function Breakdown({
  title,
  rows,
  locale,
  t,
}: {
  title: string;
  rows: Array<{ key: string; label: string; requests: number; tokens: number }>;
  locale: string;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const max = Math.max(0, ...rows.map((row) => row.tokens));
  return (
    <div className="usage-breakdown">
      <h3 className="usage-subtitle">{title}</h3>
      {rows.length === 0 ? (
        <p className="section-hint">{t("settings.usageNoBreakdown")}</p>
      ) : (
        <div className="usage-list">
          {rows.map((row) => (
            <div className="usage-row" key={row.key}>
              <div className="usage-row-head">
                <span className="usage-row-label">{row.label}</span>
                <span className="usage-row-value">
                  {t("settings.usageRowMeta", {
                    requests: count(row.requests, locale),
                    tokens: compact(row.tokens, locale),
                  })}
                </span>
              </div>
              <div className="usage-row-track" aria-hidden="true">
                <div
                  className="usage-row-fill"
                  style={{ width: `${max > 0 ? Math.max(3, (row.tokens / max) * 100) : 0}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function UsageSettings({
  activeId,
  telemetryEnabled,
  onTelemetryUpdated,
}: {
  activeId: string | null;
  telemetryEnabled: boolean | null;
  onTelemetryUpdated: (settings: ServerSettings) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [period, setPeriod] = useState<Period>("7");
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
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
    const days: 7 | 30 | 0 = period === "all" ? 0 : Number(period) as 7 | 30;
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const result = await api.usage(days);
        if (cancelled) return;
        setSnapshot(result ?? null);
        setFailed(false);
      } catch {
        if (cancelled) return;
        setFailed(true);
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

  const originLabel = (origin: string): string => {
    if (origin === "chat") return t("settings.usageOriginChat");
    if (origin === "routine") return t("settings.usageOriginRoutine");
    if (origin === "subagent") return t("settings.usageOriginSubagent");
    if (origin === "system") return t("settings.usageOriginSystem");
    return origin;
  };

  const maxDay = Math.max(
    0,
    ...(snapshot?.byDay ?? []).map((day) => totalTokens(day)),
  );
  const telemetryDisabled = activeId === null || telemetryEnabled === null || savingTelemetry;

  return (
    <div className="usage-settings">
      <p className="section-hint">{t("settings.usageScope")}</p>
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

      {!activeId ? (
        <p className="section-hint usage-state">{t("settings.usageOffline")}</p>
      ) : loading && snapshot === undefined ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : failed ? (
        <div className="notice-error usage-state" role="alert">
          <span>{t("settings.usageLoadFailed")}</span>
          <button
            type="button"
            className="btn btn-soft btn-sm"
            onClick={() => setReloadKey((value) => value + 1)}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : snapshot === null || snapshot === undefined ? (
        <p className="section-hint usage-state">{t("settings.usageUnavailable")}</p>
      ) : (
        <div className="usage-panel">
          <div className="usage-totals">
            {[
              ["settings.usageRequests", count(snapshot.totals.requests, locale)],
              ["settings.usageFailed", count(snapshot.totals.failed, locale)],
              ["settings.usageInputTokens", compact(snapshot.totals.inputTokens, locale)],
              ["settings.usageOutputTokens", compact(snapshot.totals.outputTokens, locale)],
              ["settings.usageCacheRead", compact(snapshot.totals.cacheReadTokens, locale)],
              ["settings.usageCacheWrite", compact(snapshot.totals.cacheWriteTokens, locale)],
            ].map(([key, value]) => (
              <div className="usage-total" key={key}>
                <span className="usage-total-value">{value}</span>
                <span className="usage-total-label">{t(key as Parameters<typeof t>[0])}</span>
              </div>
            ))}
          </div>

          {snapshot.totals.requests === 0 ? (
            <p className="section-hint usage-empty">{t("settings.usageEmpty")}</p>
          ) : (
            <>
              <div className="usage-section">
                <h3 className="usage-subtitle">{t("settings.usageDaily")}</h3>
                <ol className="usage-bars" aria-label={t("settings.usageDaily")}>
                  {snapshot.byDay.map((day) => {
                    const tokens = totalTokens(day);
                    const height = maxDay > 0 ? Math.max(2, (tokens / maxDay) * 100) : 0;
                    const label = t("settings.usageDayLabel", {
                      day: day.day,
                      tokens: compact(tokens, locale),
                    });
                    return (
                      <li
                        className="usage-bar-item"
                        key={day.day}
                        title={label}
                        aria-label={label}
                      >
                        <div className="usage-bar-track">
                          <div className="usage-bar-fill" style={{ height: `${height}%` }} />
                        </div>
                        <span className="usage-bar-day">{day.day.slice(5)}</span>
                      </li>
                    );
                  })}
                </ol>
              </div>

              <div className="usage-breakdowns">
                <Breakdown
                  title={t("settings.usageByProviderModel")}
                  locale={locale}
                  t={t}
                  rows={snapshot.byProviderModel.map((row) => ({
                    key: `${row.provider}/${row.model}`,
                    label: `${providerName(row.provider)} / ${row.model}`,
                    requests: row.requests,
                    tokens: totalTokens(row),
                  }))}
                />
                <Breakdown
                  title={t("settings.usageByRoutine")}
                  locale={locale}
                  t={t}
                  rows={snapshot.byRoutine.map((row) => ({
                    key: row.name,
                    label: row.name,
                    requests: row.requests,
                    tokens: totalTokens(row),
                  }))}
                />
                <Breakdown
                  title={t("settings.usageBySession")}
                  locale={locale}
                  t={t}
                  rows={snapshot.bySession.map((row) => ({
                    key: row.sessionId,
                    label: row.name,
                    requests: row.requests,
                    tokens: totalTokens(row),
                  }))}
                />
                {snapshot.byOrigin.length > 0 ? (
                  <Breakdown
                    title={t("settings.usageByOrigin")}
                    locale={locale}
                    t={t}
                    rows={snapshot.byOrigin.map((row) => ({
                      key: row.origin,
                      label: originLabel(row.origin),
                      requests: row.requests,
                      tokens: totalTokens(row),
                    }))}
                  />
                ) : null}
              </div>
            </>
          )}
        </div>
      )}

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
