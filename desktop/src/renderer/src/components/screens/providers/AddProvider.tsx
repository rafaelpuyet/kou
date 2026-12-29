import { useEffect, useState } from "react";
import { HOSTED_BASE_URLS } from "../../../../../shared/providers";
import type { ConnectorReport, ModelProvider, OfficialClient } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { accountReady, linkAccounts } from "../../../lib/accounts";
import { getBridge } from "../../../lib/bridge";
import { apiFor } from "../../../session/manager";
import { AccountList } from "../AccountList";
import { normalizeHttpUrl } from "../helpers";
import { KeyInput } from "../KeyInput";
import { KeyProviderList } from "../KeyProviderList";
import { PlanList } from "./PlanList";
import { ProviderBack } from "./ProvidersPanel";
import type { ClientsState } from "./useOfficialClients";

const COMPATIBLE = "openai-compatible";

/** Plain http is only private inside this computer. */
function travelsOpen(address: string): boolean {
  const url = normalizeHttpUrl(address);
  return url !== null && url.startsWith("http:") && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
}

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
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [accountError, setAccountError] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const [keyError, setKeyError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState<"plan" | "accounts" | "key" | null>(null);
  const linked = providers.filter((item) => item.origin !== "key").map((item) => item.name);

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
        setAccountError(t("onboarding.connectorsFailed"));
      });
    return () => {
      stopped = true;
    };
  }, [activeId]);

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function link() {
    if (busy) return;
    setBusy("accounts");
    setAccountError(null);
    try {
      const results = await linkAccounts(await apiFor(activeId), (reports ?? []).filter((report) => selected.has(report.id)), t);
      const good = new Set(results.filter((result) => result.linked).map((result) => result.provider));
      const failed = results.filter((result) => !result.linked);
      if (failed.length === 0) return await onAdded(good.size === 1 ? [...good][0] : undefined);
      setAccountError(failed.map((result) => `${result.label}: ${result.reason}`).join(" "));
    } catch {
      setAccountError(t("onboarding.providerImportFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function startPlan(id: OfficialClient["id"]) {
    setBusy("plan");
    try {
      await onPlanChange(id, { enabled: true });
      await onAdded(id);
    } finally {
      setBusy(null);
    }
  }

  function edit(change: () => void) {
    change();
    setKeyError(null);
    setUnread(false);
  }

  async function save() {
    if (busy) return;
    const baseUrl = HOSTED_BASE_URLS[kind] ?? normalizeHttpUrl(address);
    const invalid = !baseUrl
      ? t(address.trim() ? "onboarding.urlInvalid" : "onboarding.providerUrlRequired")
      : kind !== COMPATIBLE && !key.trim() ? t("onboarding.providerKeyRequired") : null;
    setKeyError(invalid);
    if (invalid || !baseUrl) return;
    setBusy("key");
    try {
      if (!unread) {
        const models = await apiFor(activeId).then((api) => api.providerModels(baseUrl, key.trim())).catch(() => []);
        if (models.length === 0) {
          setUnread(true);
          return;
        }
      }
      const host = getBridge()?.host;
      if (!host) throw new Error();
      await onAdded(await host.addProvider({ kind, name: name.trim(), baseUrl, apiKey: key.trim() }));
    } catch (caught) {
      const taken = caught instanceof Error && caught.message.includes("linked account");
      setKeyError(t(taken ? "settings.accountLinked" : "settings.providerAddFailed"));
    } finally {
      setBusy(null);
    }
  }

  const custom = kind === COMPATIBLE;
  const hosted = HOSTED_BASE_URLS[kind];
  const pending = (reports ?? []).some((report) => accountReady(report) && !linked.includes(report.id));

  return (
    <>
      <ProviderBack disabled={busy !== null} onBack={onBack} />
      <h3 className="provider-title" tabIndex={-1}>{t("settings.addProvider")}</h3>
      {clients.length > 0 && <PlanList clients={clients} disabled={busy !== null} onUse={startPlan} />}
      <section className="provider-section" aria-labelledby="provider-accounts">
        <h4 id="provider-accounts">{t("onboarding.providerDetected")}</h4>
        {reports === null ? (
          <div className="settings-loading" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        ) : reports.length > 0 || !accountError ? (
          <AccountList reports={reports} selected={selected} linked={linked} disabled={busy !== null} onToggle={toggle} />
        ) : null}
        {accountError && <p className="error-text" role="alert">{accountError}</p>}
        {pending && (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || selected.size === 0} onClick={() => void link()}>
            {busy === "accounts" && <span className="spinner" aria-hidden="true" />}
            {t("settings.accountLink")}
          </button>
        )}
      </section>
      <section className="provider-section" aria-labelledby="provider-key">
        <h4 id="provider-key">{t("settings.providerUseKey")}</h4>
        <KeyProviderList
          id="add-provider"
          value={kind}
          linked={providers.filter((item) => item.origin === "account").map((item) => item.name)}
          disabled={busy !== null}
          onChange={(next) => edit(() => setKind(next))}
        />
        {kind && (
          <form
            className="provider-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {custom && (
              <>
                <div className="field">
                  <label className="field-label" htmlFor="provider-name">{t("onboarding.providerName")}</label>
                  <input
                    id="provider-name"
                    className="input"
                    autoComplete="off"
                    maxLength={100}
                    placeholder={t("onboarding.providerNamePlaceholder")}
                    value={name}
                    disabled={busy !== null}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="provider-address">{t("onboarding.providerBaseUrl")}</label>
                  <input
                    id="provider-address"
                    className="input"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("onboarding.providerCustomUrlPlaceholder")}
                    value={address}
                    disabled={busy !== null}
                    onChange={(event) => edit(() => setAddress(event.target.value))}
                  />
                  {travelsOpen(address) && <span className="field-hint">{t("settings.providerHttp")}</span>}
                </div>
              </>
            )}
            <div className="field">
              <label className="field-label" htmlFor="provider-api-key">
                {t(custom ? "settings.providerKeyOptional" : "onboarding.providerApiKey")}
              </label>
              <KeyInput id="provider-api-key" value={key} disabled={busy !== null} onChange={(value) => edit(() => setKey(value))} />
              {hosted && <span className="field-hint">{t("onboarding.providerKeyWhere", { host: new URL(hosted).host })}</span>}
            </div>
            {unread && <p className="field-hint" role="alert">{t("settings.providerListUnread")}</p>}
            {keyError && <p className="error-text" role="alert">{keyError}</p>}
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== null}>
              {busy === "key" && <span className="spinner" aria-hidden="true" />}
              {t(unread ? "settings.providerSaveAnyway" : "settings.add")}
            </button>
          </form>
        )}
      </section>
    </>
  );
}
