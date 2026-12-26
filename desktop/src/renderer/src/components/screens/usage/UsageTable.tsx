import { useState } from "react";
import type { UsageSnapshot, UsageTotals } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { ProviderLogo } from "../../ProviderLogo";
import { providerName } from "../helpers";
import { UsageBar } from "./UsageBars";
import { compactNumber, groupTotals, percent, totalTokens, usageParts } from "./usage";

const VIEWS = ["models", "providers", "sessions", "routines", "origins"] as const;
type View = (typeof VIEWS)[number];

const VIEW_LABEL = {
  models: "settings.usageModels",
  providers: "settings.usageProviders",
  sessions: "settings.usageSessions",
  routines: "settings.usageRoutines",
  origins: "settings.usageOrigins",
} as const;

const ORIGIN_LABEL = {
  chat: "settings.usageOriginChat",
  routine: "settings.usageOriginRoutine",
  subagent: "settings.usageOriginSubagent",
  system: "settings.usageOriginSystem",
} as const;

interface Row {
  key: string;
  label: string;
  provider?: string;
  detail?: string;
  totals: UsageTotals;
}

export function UsageTable({ snapshot }: { snapshot: UsageSnapshot }) {
  const { t, locale } = useI18n();
  const [view, setView] = useState<View>("models");

  function rowsFor(): Row[] {
    switch (view) {
      case "models":
        return snapshot.byProviderModel.map((row) => ({
          key: `${row.provider}/${row.model}`,
          label: row.model,
          provider: row.provider,
          detail: providerName(row.provider),
          totals: row,
        }));
      case "providers":
        return groupTotals(snapshot.byProviderModel, (row) => row.provider).map(([provider, totals]) => ({
          key: provider,
          label: providerName(provider),
          provider,
          totals,
        }));
      case "sessions":
        return snapshot.bySession.map((row) => ({ key: row.sessionId, label: row.name, totals: row }));
      case "routines":
        return snapshot.byRoutine.map((row) => ({ key: row.name, label: row.name, totals: row }));
      case "origins":
        return snapshot.byOrigin.map((row) => ({
          key: row.origin,
          label: Object.hasOwn(ORIGIN_LABEL, row.origin)
            ? t(ORIGIN_LABEL[row.origin as keyof typeof ORIGIN_LABEL])
            : row.origin,
          totals: row,
        }));
    }
  }

  const rows = rowsFor().sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals));
  const max = Math.max(1, ...rows.map((row) => totalTokens(row.totals)));
  const sum = rows.reduce((total, row) => total + totalTokens(row.totals), 0);
  return (
    <div className="usage-section">
      <h3 className="settings-heading">{t("settings.usageWhere")}</h3>
      <div className="agenda-filters">
        {VIEWS.map((key) => (
          <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}>
            {t(VIEW_LABEL[key])}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="section-hint">{t("settings.usageNoBreakdown")}</p>
      ) : (
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">{t("settings.usageName")}</th>
              <th scope="col">{t("settings.usageRequests")}</th>
              <th scope="col" className="is-extra">{t("settings.usageFresh")}</th>
              <th scope="col" className="is-extra">{t("settings.usageCache")}</th>
              <th scope="col" className="is-extra">{t("settings.usageOutputTokens")}</th>
              <th scope="col">{t("settings.usageTotal")}</th>
              <th scope="col">{t("settings.usageShare")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, label, provider, detail, totals }) => {
              const parts = usageParts(totals);
              const total = totalTokens(totals);
              return (
                <tr key={key}>
                  <th scope="row">
                    <span className="usage-name">
                      {provider && <ProviderLogo provider={provider} size={20} />}
                      <span>
                        {label}
                        {detail && <small>{detail}</small>}
                      </span>
                    </span>
                  </th>
                  <td>
                    {totals.requests.toLocaleString(locale)}
                    {totals.failed > 0 && (
                      <small className="is-failed">{t("settings.usageFailedCount", { count: totals.failed })}</small>
                    )}
                  </td>
                  <td className="is-extra">{compactNumber(parts.fresh, locale)}</td>
                  <td className="is-extra">{compactNumber(parts.read + parts.write, locale)}</td>
                  <td className="is-extra">{compactNumber(parts.output, locale)}</td>
                  <td><strong>{compactNumber(total, locale)}</strong></td>
                  <td>
                    <UsageBar totals={totals} width={(total / max) * 100} />
                    <small>{percent(total, sum, locale)}</small>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
