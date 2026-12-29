import { useEffect, useRef, useState } from "react";
import type { ModelProvider, OfficialClient } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { ErrorState } from "../../ErrorState";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { providerLabel, type Translate } from "../helpers";
import type { CatalogState } from "../useModelCatalog";
import { AddProvider } from "./AddProvider";
import { planName, planProblem } from "./plans";
import { ProviderDetail } from "./ProviderDetail";
import { useOfficialClients } from "./useOfficialClients";

const ORIGINS = {
  account: "settings.providerFromAccount",
  key: "settings.providerFromKey",
  config: "settings.providerFromConfig",
} as const;

/** How it is linked and what it offers, in one line. */
export function providerLine(provider: ModelProvider, t: Translate, plan?: OfficialClient): string {
  const problem = plan && planProblem(plan, t);
  if (problem) return problem;
  const count = provider.models.length;
  if (count === 0 && !provider.decisionModels?.length) return t("settings.providerSilent");
  return [
    plan ? t("settings.planInUse") : provider.origin && t(ORIGINS[provider.origin]),
    count === 1 ? t("settings.providerModelOne") : count > 0 && t("settings.providerModelCount", { count }),
  ]
    .filter(Boolean)
    .join(" · ");
}

type View = { name: "list"; from?: string } | { name: "add" } | { name: "detail"; provider: string };

export function ProvidersPanel({ activeId, local, state }: { activeId: string; local: boolean; state: CatalogState }) {
  const { t } = useI18n();
  const { catalog, failure, loading, reload } = state;
  const { clients, change } = useOfficialClients(activeId);
  const [view, setView] = useState<View>({ name: "list" });
  const root = useRef<HTMLDivElement>(null);
  const shown = useRef(view);

  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    const rows = [...(root.current?.querySelectorAll<HTMLElement>("[data-provider]") ?? [])];
    const from = view.name === "list" ? rows.find((row) => row.dataset.provider === view.from) : undefined;
    (from ?? root.current?.querySelector<HTMLElement>("h3, .provider-add"))?.focus();
  }, [view]);

  if (catalog === undefined) {
    return failure ? (
      <ErrorState title={t("settings.providersLoadError")} cause={failure} onRetry={() => void reload()} />
    ) : (
      <div className="settings-loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }

  const providers = catalog?.providers ?? [];
  const open = view.name === "detail" ? providers.find((item) => item.name === view.provider) : undefined;
  const planOf = (provider: ModelProvider) => clients?.find((client) => client.enabled && client.id === provider.name);
  const nameOf = (provider: ModelProvider) => {
    const plan = planOf(provider);
    return plan ? planName(plan.id, t) : providerLabel(provider);
  };
  const back = () => setView({ name: "list", from: open?.name });

  async function added(provider?: string) {
    await reload();
    setView(provider ? { name: "detail", provider } : { name: "list" });
  }

  return (
    <div ref={root} className="providers">
      {open ? (
        <ProviderDetail
          key={open.name}
          activeId={activeId}
          local={local}
          provider={open}
          providers={providers}
          plan={planOf(open)}
          onPlanChange={change}
          reload={reload}
          onBack={back}
        />
      ) : view.name === "add" ? (
        <AddProvider activeId={activeId} providers={providers} clients={clients} onPlanChange={change} onAdded={added} onBack={back} />
      ) : (
        <>
          {providers.length > 0 ? (
            <ul className="provider-list">
              {providers.map((provider) => (
                <li key={provider.name}>
                  <button
                    type="button"
                    className="provider-line"
                    data-provider={provider.name}
                    onClick={() => setView({ name: "detail", provider: provider.name })}
                  >
                    <ProviderLogo provider={provider.name} label={nameOf(provider)} size={32} />
                    <span className="option-text">
                      <strong>{nameOf(provider)}</strong>
                      <small>{providerLine(provider, t, planOf(provider))}</small>
                    </span>
                    <Icon name="chevronRight" size={16} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty-note">{t("settings.providersEmpty")}</p>
          )}
          {local ? (
            <button type="button" className="btn btn-soft btn-sm provider-add" disabled={loading} onClick={() => setView({ name: "add" })}>
              <Icon name="plus" size={15} />
              <span>{t("settings.addProvider")}</span>
            </button>
          ) : (
            <p className="field-hint">{t("settings.providersRemote")}</p>
          )}
        </>
      )}
    </div>
  );
}

export function ProviderBack({ label, disabled = false, onBack }: { label?: string; disabled?: boolean; onBack: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="btn btn-ghost btn-sm provider-back" disabled={disabled} onClick={onBack}>
      <Icon name="arrowLeft" size={16} />
      {label ?? t("settings.manageProviders")}
    </button>
  );
}
