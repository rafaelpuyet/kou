import type { ConnectorReport, OfficialClient } from "../../api/models";
import { useI18n } from "../../i18n";
import { accountReady } from "../../lib/accounts";
import { Icon } from "../Icon";
import { ProviderLogo } from "../ProviderLogo";
import { connectorStateText } from "./helpers";
import { OptionRow } from "./OptionRow";
import { planName, planNotice, planProblem } from "./providers/plans";

/** What can be linked on this computer, plans first, and apart what cannot. */
export function AccountList({
  reports,
  plans,
  selected,
  selectedPlans,
  disabled,
  onToggle,
  onTogglePlan,
}: {
  reports: ConnectorReport[];
  plans: OfficialClient[];
  selected: Set<string>;
  selectedPlans: Set<string>;
  disabled: boolean;
  onToggle: (id: string) => void;
  onTogglePlan: (id: OfficialClient["id"]) => void;
}) {
  const { t } = useI18n();
  const ready = reports.filter(accountReady);
  const unavailable = reports.filter((report) => !accountReady(report));
  const usable = plans.filter((plan) => !planProblem(plan, t));
  const unusable = plans.filter((plan) => !usable.includes(plan));

  function planRow(plan: OfficialClient) {
    const checked = selectedPlans.has(plan.id);
    const name = planName(plan.id, t);
    const problem = planProblem(plan, t);
    return (
      <OptionRow
        key={`plan-${plan.id}`}
        type={problem ? undefined : "checkbox"}
        checked={checked}
        disabled={disabled}
        logo={<ProviderLogo provider={plan.id} label={name} />}
        title={name}
        hint={problem ?? (checked && planNotice(plan.id, t) || t("settings.planReady"))}
        onChange={() => onTogglePlan(plan.id)}
      />
    );
  }

  function row(report: ConnectorReport) {
    const available = ready.includes(report);
    const state = connectorStateText(report, t);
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
      {ready.length + usable.length > 0 ? (
        <div className="option-list">{usable.map(planRow)}{ready.map(row)}</div>
      ) : (
        <p className="section-hint">{t("onboarding.providerNoneDetected")}</p>
      )}
      {unavailable.length + unusable.length > 0 && (
        <details className="advanced welcome-unavailable" open={ready.length + usable.length === 0}>
          <summary>
            <Icon name="chevronRight" size={16} />
            {t("welcome.unavailable", { count: unavailable.length + unusable.length })}
          </summary>
          <div className="option-list">{unusable.map(planRow)}{unavailable.map(row)}</div>
        </details>
      )}
    </>
  );
}
