import type { UsageSnapshot } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { percent, totalTokens } from "./usage";

const SAME = 0.05;

/** The period in plain words: against the one before when it is known, and who used the most. */
export function UsageLead({ snapshot, previous, days }: { snapshot: UsageSnapshot; previous: number | null; days: number }) {
  const { t, locale } = useI18n();
  const total = totalTokens(snapshot.totals);
  const change = previous ? total / previous - 1 : null;
  const [top] = [...snapshot.bySession].sort((a, b) => totalTokens(b) - totalTokens(a));
  const headline =
    change === null
      ? t("settings.usageAsked", { requests: snapshot.totals.requests.toLocaleString(locale) })
      : Math.abs(change) < SAME
        ? t("settings.usageSame", { days })
        : t(change > 0 ? "settings.usageMore" : "settings.usageLess", {
            change: percent(Math.abs(change), 1, locale),
            days,
          });
  return (
    <p className="usage-lead">
      <strong>{headline}</strong>
      {top && totalTokens(top) > 0
        ? t("settings.usageTop", { name: top.name, share: percent(totalTokens(top), total, locale) })
        : null}
    </p>
  );
}
