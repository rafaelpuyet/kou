import type { ConnectorReport } from "../../api/models";
import { useI18n } from "../../i18n";
import { accountReady } from "../../lib/accounts";
import { Icon } from "../Icon";
import { ProviderLogo } from "../ProviderLogo";
import { connectorStateText } from "./helpers";
import { OptionRow } from "./OptionRow";

/** The accounts found on this computer: the ones that can be linked, and apart the ones that cannot. */
export function AccountList({
  reports,
  selected,
  linked = [],
  disabled,
  onToggle,
}: {
  reports: ConnectorReport[];
  selected: Set<string>;
  /** Ids already linked: they only inform. */
  linked?: string[];
  disabled: boolean;
  onToggle: (id: string) => void;
}) {
  const { t } = useI18n();
  const ready = reports.filter(accountReady);
  const unavailable = reports.filter((report) => !accountReady(report));

  function row(report: ConnectorReport) {
    const done = linked.includes(report.id);
    const available = ready.includes(report) && !done;
    const state = done ? t("settings.accountLinked") : connectorStateText(report, t);
    return (
      <OptionRow
        key={report.id}
        type={available ? "checkbox" : undefined}
        checked={selected.has(report.id)}
        disabled={disabled}
        logo={<ProviderLogo provider={report.id} label={report.label} />}
        title={report.label}
        hint={available && report.id === "opencode" ? `${state} · ${t("onboarding.opencodeAccount")}` : state}
        onChange={() => onToggle(report.id)}
      />
    );
  }

  return (
    <>
      {ready.length > 0 ? (
        <div className="option-list">{ready.map(row)}</div>
      ) : (
        <p className="section-hint">{t("onboarding.providerNoneDetected")}</p>
      )}
      {unavailable.length > 0 && (
        <details className="advanced welcome-unavailable">
          <summary>
            <Icon name="chevronRight" size={16} />
            {t("welcome.unavailable", { count: unavailable.length })}
          </summary>
          <div className="option-list">{unavailable.map(row)}</div>
        </details>
      )}
    </>
  );
}
