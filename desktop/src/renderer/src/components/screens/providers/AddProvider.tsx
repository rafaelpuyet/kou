import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ConnectorReport, ModelProvider, OfficialClient } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { accountReady, linkAccounts } from "../../../lib/accounts";
import { apiFor } from "../../../session/manager";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { connectorStateText } from "../helpers";
import { keyProviders } from "../KeyProviderList";
import { OptionRow } from "../OptionRow";
import { KeyForm } from "./KeyForm";
import { planFailure, planName, planNotice, planProblem } from "./plans";
import { ProviderBack } from "./ProvidersPanel";
import type { ClientsState } from "./useOfficialClients";

interface Entry {
  id: string;
  title: string;
  hint: string;
  /** Without it the provider cannot be added yet, and the hint says why. */
  onChoose?: () => void;
}

/** Every provider Kou can use. Choosing one adds it, or asks for what it still needs. */
export function AddProvider({
  activeId,
  providers,
  clients = [],
  onPlanChange,
  onAdded,
  onBack,
}: {
  activeId: string;
  providers: ModelProvider[];
  clients?: OfficialClient[];
  onPlanChange: ClientsState["change"];
  /** With an id, goes to that provider; without it, back to the list. */
  onAdded: (provider?: string) => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const [reports, setReports] = useState<ConnectorReport[] | null>(null);
  const [chosen, setChosen] = useState<{ id: string; title: string; notice?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const linked = providers.filter((item) => item.origin === "account").map((item) => item.name);

  useEffect(() => {
    let stopped = false;
    void apiFor(activeId)
      .then((api) => api.connectors(true))
      .then((list) => {
        if (!stopped) setReports(list);
      })
      .catch(() => {
        if (stopped) return;
        setReports([]);
        setError(t("onboarding.connectorsFailed"));
      });
    return () => {
      stopped = true;
    };
  }, [activeId]);

  function open(next: typeof chosen) {
    setError(null);
    setChosen(next);
    requestAnimationFrame(() => title.current?.focus());
  }

  async function add(id: string, action: () => Promise<string | undefined>) {
    if (busy) return;
    setBusy(id);
    setError(null);
    try {
      await onAdded(await action());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("settings.providerAddFailed"));
    } finally {
      setBusy(null);
    }
  }

  const startPlan = (id: OfficialClient["id"]) => add(id, async () => {
    await onPlanChange(id, { enabled: true }).catch((caught: unknown) => {
      throw new Error(planFailure(caught, id, t));
    });
    return id;
  });

  const link = (report: ConnectorReport) => add(report.id, async () => {
    const results = await linkAccounts(await apiFor(activeId), [report], t);
    const good = new Set(results.filter((result) => result.linked).map((result) => result.provider));
    if (good.size === 0) throw new Error(results.map((result) => result.reason).filter(Boolean).join(" "));
    return good.size === 1 ? [...good][0] : undefined;
  });

  const plans = clients.filter((client) => !client.enabled).map((client): Entry => {
    const name = planName(client.id, t);
    const problem = planProblem(client, t);
    const notice = planNotice(client.id, t);
    return {
      id: client.id, title: name, hint: problem ?? t("settings.planReady"),
      ...(problem ? {} : { onChoose: () => (notice ? open({ id: client.id, title: name, notice }) : void startPlan(client.id)) }),
    };
  });
  const accounts = (reports ?? []).filter((report) => !linked.includes(report.id)).map((report): Entry => ({
    id: report.id, title: report.label, hint: connectorStateText(report, t),
    ...(accountReady(report) ? { onChoose: () => void link(report) } : {}),
  }));
  const keys = keyProviders(t).filter(({ value }) => !linked.includes(value)).map(({ value, label, hint }): Entry => ({
    id: value, title: label, hint, onChoose: () => open({ id: value, title: label }),
  }));
  const entries = [...plans, ...accounts, ...keys];
  const unavailable = entries.filter((entry) => !entry.onChoose);

  const list = (rows: Entry[]): ReactNode => (
    <ul className="provider-list">
      {rows.map((entry) => {
        const logo = <ProviderLogo provider={entry.id} label={entry.title} size={32} />;
        return (
          <li key={`${entry.id} ${entry.title}`}>
            {entry.onChoose ? (
              <button type="button" className="provider-line" disabled={busy !== null} onClick={entry.onChoose}>
                {logo}
                <span className="option-text">
                  <strong>{entry.title}</strong>
                  <small>{entry.hint}</small>
                </span>
                {busy === entry.id ? <span className="spinner" aria-hidden="true" /> : <Icon name="chevronRight" size={16} />}
              </button>
            ) : (
              <OptionRow logo={logo} title={entry.title} hint={entry.hint} />
            )}
          </li>
        );
      })}
    </ul>
  );
  const failure = error && <p className="error-text" role="alert">{error}</p>;

  if (chosen) {
    return (
      <>
        <ProviderBack label={t("settings.addProvider")} disabled={busy !== null} onBack={() => open(null)} />
        <div className="provider-head">
          <ProviderLogo provider={chosen.id} label={chosen.title} size={40} />
          <h3 ref={title} tabIndex={-1}>{chosen.title}</h3>
        </div>
        {chosen.notice ? (
          <>
            <p className="provider-notice">{chosen.notice}</p>
            {failure}
            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={() => void startPlan(chosen.id as OfficialClient["id"])}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {t("settings.planUse")}
            </button>
          </>
        ) : (
          <KeyForm activeId={activeId} kind={chosen.id} onAdded={onAdded} />
        )}
      </>
    );
  }

  return (
    <>
      <ProviderBack disabled={busy !== null} onBack={onBack} />
      <h3 ref={title} className="provider-title" tabIndex={-1}>{t("settings.addProvider")}</h3>
      {failure}
      {reports === null ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : (
        <>
          {list(entries.filter((entry) => entry.onChoose))}
          {unavailable.length > 0 && (
            <details className="advanced welcome-unavailable">
              <summary>
                <Icon name="chevronRight" size={16} />
                {t("welcome.unavailable", { count: unavailable.length })}
              </summary>
              {list(unavailable)}
            </details>
          )}
        </>
      )}
    </>
  );
}
