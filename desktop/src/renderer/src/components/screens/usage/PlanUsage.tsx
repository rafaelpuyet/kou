import { useEffect, useState } from "react";
import type { PlanLimits, PlanWindow } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { formatUpcoming } from "../../../lib/format";
import { apiFor } from "../../../session/manager";
import { ProviderLogo } from "../../ProviderLogo";
import type { Translate } from "../helpers";
import { planName } from "../providers/plans";
import { percent } from "./usage";

const HIGH = 90;
const HOUR = 60;
const PERIODS = { 1440: "usage.day", 10080: "usage.week", 43200: "usage.month" } as const;

function windowName({ minutes, name }: PlanWindow, t: Translate): string {
  const period = minutes === null ? t("usage.plan")
    : Object.hasOwn(PERIODS, minutes) ? t(PERIODS[minutes as keyof typeof PERIODS])
    : t("usage.hours", { hours: Math.round(minutes / HOUR) });
  return name ? `${period}, ${name}` : period;
}

function Window({ window }: { window: PlanWindow }) {
  const { t, locale } = useI18n();
  const used = Math.min(100, Math.max(0, window.usedPercent));
  const label = windowName(window, t);
  const share = percent(used, 100, locale);
  return (
    <li className={`plan-window${used >= HIGH ? " is-high" : ""}`}>
      <span className="plan-window-name">{label}</span>
      <span className="plan-window-used">{t(used >= 100 ? "usage.spent" : "usage.used", { share })}</span>
      <meter className="plan-meter" aria-label={label} max={100} value={used} />
      {window.resetsAt !== null && <small>{t("usage.resets", { when: formatUpcoming(window.resetsAt, locale) })}</small>}
    </li>
  );
}

/** What is left of each subscription and when it starts again. */
export function PlanUsage({ activeId }: { activeId: string }) {
  const { t } = useI18n();
  const [plans, setPlans] = useState<PlanLimits[] | undefined>(undefined);

  useEffect(() => {
    let stopped = false;
    setPlans(undefined);
    void apiFor(activeId)
      .then((api) => api.planLimits())
      .catch(() => [])
      .then((list) => {
        if (!stopped) setPlans(list);
      });
    return () => {
      stopped = true;
    };
  }, [activeId]);

  if (plans === undefined) {
    return (
      <div className="settings-loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{t("usage.plansLoading")}</span>
      </div>
    );
  }
  if (plans.length === 0) return null;
  return (
    <section className="usage-section" aria-labelledby="usage-plans">
      <h3 id="usage-plans" className="settings-heading">{t("settings.plans")}</h3>
      <ul className="plan-usage">
        {plans.map((plan) => (
          <li key={plan.id}>
            <span className="usage-name">
              <ProviderLogo provider={plan.id} size={28} />
              <span>
                {planName(plan.id, t)}
                {plan.plan && <small>{plan.plan.toLowerCase() === "free" ? t("usage.free") : plan.plan.charAt(0).toUpperCase() + plan.plan.slice(1)}</small>}
              </span>
            </span>
            {plan.windows?.length ? (
              <ul className="plan-windows">
                {plan.windows.map((window, index) => <Window key={`${window.minutes}-${window.name ?? index}`} window={window} />)}
              </ul>
            ) : (
              <p className="section-hint">{t("usage.plansUnknown")}</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
