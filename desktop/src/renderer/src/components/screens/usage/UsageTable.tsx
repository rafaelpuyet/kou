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

export interface UsageRow {
  key: string;
  label: string;
  provider?: string;
  detail?: string;
  totals: UsageTotals;
  onOpen?: () => void;
}

export type UsageModel = UsageSnapshot["byProviderModel"][number];

export function UsageTable({ snapshot, onModel }: { snapshot: UsageSnapshot; onModel: (model: UsageModel) => void }) {
  const { t } = useI18n();
  const [view, setView] = useState<View>("models");

  function rowsFor(): UsageRow[] {
    switch (view) {
      case "models":
        return snapshot.byProviderModel.map((row) => ({
          key: `${row.provider}/${row.model}`,
          label: row.model,
          provider: row.provider,
          detail: providerName(row.provider),
          totals: row,
          ...(snapshot.bySessionModel ? { onOpen: () => onModel(row) } : {}),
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
      <UsageRows rows={rowsFor()} />
    </div>
  );
}

export function UsageRows({ rows: given }: { rows: UsageRow[] }) {
  const { t, locale } = useI18n();
  if (given.length === 0) return <p className="section-hint">{t("settings.usageNoBreakdown")}</p>;
  const rows = [...given].sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals));
  const max = Math.max(1, ...rows.map((row) => totalTokens(row.totals)));
  const sum = rows.reduce((total, row) => total + totalTokens(row.totals), 0);
  return (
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
        {rows.map(({ key, label, provider, detail, totals, onOpen }) => {
          const parts = usageParts(totals);
          const total = totalTokens(totals);
          return (
            <tr key={key}>
              <th scope="row">
                <span className="usage-name">
                  {provider && <ProviderLogo provider={provider} size={20} />}
                  <span>
                    {onOpen ? <button type="button" className="usage-open" onClick={onOpen}>{label}</button> : label}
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
  );
}
