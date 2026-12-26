import type { UsageSnapshot } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { providerName } from "../helpers";
import { UsageSplit } from "./UsageBars";
import { type UsageModel, UsageRows } from "./UsageTable";
import { compactNumber, percent, totalTokens } from "./usage";

export function UsageModelDetail({ snapshot, model, onBack }: { snapshot: UsageSnapshot; model: UsageModel; onBack: () => void }) {
  const { t, locale } = useI18n();
  const total = totalTokens(model);
  const sessions = (snapshot.bySessionModel ?? []).filter(
    (row) => row.provider === model.provider && row.model === model.model,
  );
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm usage-back" onClick={onBack}>
        <Icon name="arrowLeft" size={16} />
        {t("settings.usageAll")}
      </button>
      <h3 className="usage-model">
        <ProviderLogo provider={model.provider} size={28} />
        <span>
          {model.model}
          <small>{providerName(model.provider)}</small>
        </span>
      </h3>
      <p className="usage-total">
        <strong>{t("settings.usageTokens", { tokens: compactNumber(total, locale) })}</strong>
        {t("settings.usageModelSummary", {
          requests: model.requests.toLocaleString(locale),
          share: percent(total, totalTokens(snapshot.totals), locale),
        })}
      </p>
      <UsageSplit totals={model} />
      <div className="usage-section">
        <h3 className="settings-heading">{t("settings.usageModelSessions")}</h3>
        <UsageRows rows={sessions.map((row) => ({ key: row.sessionId, label: row.name, totals: row }))} />
      </div>
    </>
  );
}
