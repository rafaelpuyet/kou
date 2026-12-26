import type { UsageTotals } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { intlLocale } from "../../../lib/format";
import { PART_LABEL, PARTS, compactNumber, groupTotals, percent, totalTokens, usageParts } from "./usage";

const MAX_DAYS = 31;
const LABELLED_COLUMNS = 10;

export function UsageBar({ totals, width = 100 }: { totals: UsageTotals; width?: number }) {
  const { t, locale } = useI18n();
  const parts = usageParts(totals);
  return (
    <span
      className="usage-bar"
      role="img"
      aria-label={PARTS.map((part) => `${t(PART_LABEL[part])}: ${compactNumber(parts[part], locale)}`).join(", ")}
      style={{ width: `${width}%` }}
    >
      {PARTS.filter((part) => parts[part] > 0).map((part) => (
        <i key={part} className={`is-${part}`} style={{ flexGrow: parts[part] }} />
      ))}
    </span>
  );
}

export function UsageSplit({ totals }: { totals: UsageTotals }) {
  const { t, locale } = useI18n();
  const parts = usageParts(totals);
  const hints = {
    fresh: t("settings.usageFreshHint"),
    read: t("settings.usageCacheReadHint"),
    output: t("settings.usageOutputHint"),
    write: t("settings.usageCacheWriteHint"),
  };
  return (
    <>
      <UsageBar totals={totals} />
      <dl className="usage-legend">
        {PARTS.map((part) => (
          <div key={part}>
            <dt>
              <i className={`is-${part}`} aria-hidden="true" />
              {t(PART_LABEL[part])}
            </dt>
            <dd>
              {`${compactNumber(parts[part], locale)}, ${percent(parts[part], totalTokens(totals), locale)}`}
              <small>{hints[part]}</small>
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/** Tokens per day, or per month when the period is too long for one column a day. */
export function UsageDays({ days }: { days: Array<{ day: string } & UsageTotals> }) {
  const { t, locale } = useI18n();
  const monthly = days.length > MAX_DAYS;
  const columns = groupTotals(days, ({ day }) => (monthly ? day.slice(0, 7) : day));
  const max = Math.max(1, ...columns.map(([, totals]) => totalTokens(totals)));
  const format = new Intl.DateTimeFormat(
    intlLocale(locale),
    monthly ? { month: "short", year: "2-digit" } : columns.length > LABELLED_COLUMNS ? { day: "numeric", month: "short" } : { weekday: "short", day: "numeric" },
  );
  const step = Math.ceil(columns.length / LABELLED_COLUMNS);
  return (
    <div className="usage-section">
      <h3 className="settings-heading">{t(monthly ? "settings.usageMonthly" : "settings.usageDaily")}</h3>
      <ol className="usage-days">
        {columns.map(([key, totals], index) => {
          const parts = usageParts(totals);
          const total = totalTokens(totals);
          const at = new Date(`${monthly ? `${key}-01` : key}T12:00:00`);
          const label = Number.isNaN(at.getTime()) ? key : format.format(at);
          return (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the detail also opens with the keyboard.
            <li key={key} tabIndex={0} aria-label={t("settings.usageDayLabel", { day: label, tokens: compactNumber(total, locale) })}>
              {step === 1 && <span className="usage-day-total">{compactNumber(total, locale)}</span>}
              <span className="usage-column" style={{ height: `${(total / max) * 130}px` }}>
                {[...PARTS].reverse().filter((part) => parts[part] > 0).map((part) => (
                  <i key={part} className={`is-${part}`} style={{ flexGrow: parts[part] }} />
                ))}
              </span>
              <span className="usage-day-label">{index % step === 0 ? label : ""}</span>
              <span className="usage-tip">
                <strong>{`${label}, ${compactNumber(total, locale)}`}</strong>
                {PARTS.map((part) => (
                  <span key={part}>
                    <i className={`is-${part}`} aria-hidden="true" />
                    {t(PART_LABEL[part])}
                    <b>{compactNumber(parts[part], locale)}</b>
                  </span>
                ))}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
