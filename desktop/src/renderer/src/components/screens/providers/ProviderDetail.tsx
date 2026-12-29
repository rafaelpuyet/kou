import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import type { ModelProvider, OfficialClient } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { getBridge } from "../../../lib/bridge";
import { apiFor } from "../../../session/manager";
import { SwitchRow } from "../../../screens/settings/SwitchRow";
import { useAppStore } from "../../../store/app";
import { Icon } from "../../Icon";
import { ProviderLogo } from "../../ProviderLogo";
import { normalizeSearch, PAY_PER_USE_PROVIDER, providerLabel } from "../helpers";
import { bareModel } from "../model-fields/types";
import { planName } from "./PlanList";
import { ProviderBack, providerLine } from "./ProvidersPanel";
import type { ClientsState } from "./useOfficialClients";

/** Profiles left without their main model and without their fallback; `null` when it could not be known. */
type Affected = { primary: string[]; fallback: string[] } | null;

export function ProviderDetail({
  activeId,
  local,
  provider,
  providers,
  plan,
  onPlanChange,
  reload,
  onBack,
}: {
  activeId: string;
  local: boolean;
  provider: ModelProvider;
  providers: ModelProvider[];
  /** The official app behind this provider, when it lends a plan. */
  plan?: OfficialClient;
  onPlanChange: ClientsState["change"];
  reload: () => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [affected, setAffected] = useState<Affected | undefined>(undefined);
  const cancel = useRef<HTMLButtonElement>(null);
  const unlink = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);

  const name = plan ? planName(plan.id, t) : providerLabel(provider);
  const account = provider.origin === "account";
  const removeText = t(plan ? "settings.planStop" : account ? "settings.providerUnlink" : "common.remove");
  // The Zen service comes with the OpenCode account and leaves with it.
  const companion = provider.name === "opencode"
    ? providers.find((item) => item.name === PAY_PER_USE_PROVIDER && item.origin === "account")
    : undefined;
  const models = provider.models.map((entry) => ({ ...entry, id: bareModel(provider.name, entry.id) }));
  const words = normalizeSearch(query).split(" ");
  const found = models.filter((entry) => words.every((word) => normalizeSearch(entry.id).includes(word)));

  useEffect(() => {
    if (affected !== undefined) cancel.current?.focus();
  }, [affected]);

  useEffect(() => {
    if (adding) field.current?.focus();
  }, [adding]);

  async function run(action: () => Promise<void>, failed: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof ApiError && caught.message ? `${failed} ${caught.message}` : failed);
    } finally {
      setBusy(false);
    }
  }

  const add = (id: string) =>
    run(async () => {
      if (!id.trim()) return;
      await (await apiFor(activeId)).addCustomModel(provider.name, bareModel(provider.name, id.trim()));
      await reload();
      setModel("");
      setQuery("");
      setAdding(false);
    }, t("settings.modelAddFailed"));

  const drop = (id: string) =>
    run(async () => {
      await (await apiFor(activeId)).removeCustomModel(provider.name, id);
      await reload();
    }, t("settings.modelRemoveFailed"));

  const ask = () =>
    run(async () => {
      const gone = [provider.name, companion?.name];
      const profiles = await apiFor(activeId).then((api) => api.modelProfiles()).catch(() => null);
      const primary = profiles?.filter((profile) => gone.includes(profile.primary.provider)) ?? [];
      const fallback = profiles?.filter((profile) => !primary.includes(profile) && profile.fallback && gone.includes(profile.fallback.provider)) ?? [];
      setAffected(profiles && { primary: primary.map((item) => item.name), fallback: fallback.map((item) => item.name) });
    }, t("settings.providerRemoveFailed"));

  const remove = () =>
    run(async () => {
      // A key lives on this computer, and the server learns from there; everything else, the other way round.
      if (plan) await onPlanChange(plan.id, { enabled: false });
      else if (provider.origin !== "key") await (await apiFor(activeId)).removeProvider(provider.name);
      if (local && !plan) await getBridge()?.host.forgetProvider(provider.name);
      await reload();
      toast(t(plan ? "settings.planStopped" : "settings.providerRemoved", { name }), "success");
      onBack();
    }, t("settings.providerRemoveFailed"));

  function closeConfirm() {
    setAffected(undefined);
    requestAnimationFrame(() => unlink.current?.focus());
  }

  return (
    <>
      <ProviderBack disabled={busy} onBack={onBack} />
      <div className="provider-head">
        <ProviderLogo provider={provider.name} label={name} size={40} />
        <div className="option-text">
          <h3 tabIndex={-1}>{name}</h3>
          <small>{providerLine(provider, t, plan)}</small>
        </div>
      </div>
      {plan && plan.id !== "antigravity" && (
        <div className="provider-routines">
          <SwitchRow
            id="plan-routines"
            label={t("settings.planRoutines")}
            checked={plan.routines}
            disabled={busy}
            onChange={(routines) => void run(() => onPlanChange(plan.id, { routines }), t("settings.planFailed"))}
          />
        </div>
      )}
      {models.length > 7 && (
        <label className="provider-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            className="input"
            aria-label={t("settings.providerModelSearch")}
            placeholder={t("settings.providerModelSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      {found.length > 0 ? (
        <ul className="provider-models" aria-label={t("settings.sectionAgent")}>
          {found.map((entry) => (
            <li key={entry.id}>
              <span className="provider-model-name">{entry.id}</span>
              {entry.free && <small>{t("settings.freeModel")}</small>}
              {entry.custom && (
                <>
                  <small>{t("settings.modelCustom")}</small>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={t("settings.modelRemove", { model: entry.id })}
                    title={t("settings.modelRemove", { model: entry.id })}
                    disabled={busy}
                    onClick={() => void drop(entry.id)}
                  >
                    <Icon name="x" size={15} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-note">{t(models.length > 0 ? "settings.modelNoMatches" : "settings.providerNoModels")}</p>
      )}
      {adding ? (
        <form
          className="field provider-model-add"
          onSubmit={(event) => {
            event.preventDefault();
            void add(model);
          }}
        >
          <label className="field-label" htmlFor="provider-model">{t("settings.modelAdd")}</label>
          <div className="provider-model-row">
            <input
              ref={field}
              id="provider-model"
              className="input"
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              value={model}
              disabled={busy}
              aria-describedby="provider-model-hint"
              onChange={(event) => setModel(event.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !model.trim()}>
              {t("settings.add")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setAdding(false)}>
              {t("common.cancel")}
            </button>
          </div>
          <span id="provider-model-hint" className="field-hint">{t("settings.modelAddHint")}</span>
        </form>
      ) : (
        <button
          type="button"
          className="btn btn-soft btn-sm provider-add"
          disabled={busy}
          onClick={() => {
            if (found.length === 0) setModel(query.trim());
            setAdding(true);
          }}
        >
          <Icon name="plus" size={15} />
          <span>{t("settings.modelAdd")}</span>
        </button>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      {!local && provider.origin === "key" ? (
        <p className="field-hint">{t("settings.providerKeyElsewhere")}</p>
      ) : affected === undefined ? (
        <button type="button" ref={unlink} className="link-btn provider-unlink" disabled={busy} onClick={() => void ask()}>
          {removeText}
        </button>
      ) : (
        <fieldset
          className="device-confirm provider-confirm"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) closeConfirm();
          }}
        >
          <legend>{t(plan ? "settings.planStopTitle" : account ? "settings.providerUnlinkTitle" : "settings.providerRemoveTitle", { name })}</legend>
          {affected === null && <span>{t("settings.providerInUseUnknown")}</span>}
          {affected && affected.primary.length > 0 && (
            <span>{t("settings.providerInUse", { names: affected.primary.join(", ") })}</span>
          )}
          {affected && affected.fallback.length > 0 && (
            <span>{t("settings.providerInUseFallback", { names: affected.fallback.join(", ") })}</span>
          )}
          {affected && affected.primary.length + affected.fallback.length === 0 && (
            <span>{t("settings.providerNotInUse")}</span>
          )}
          {companion && <span>{t("settings.providerCompanion", { name: providerLabel(companion) })}</span>}
          <div className="profile-row">
            <button type="button" ref={cancel} className="btn btn-ghost btn-sm" disabled={busy} onClick={closeConfirm}>
              {t("common.cancel")}
            </button>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void remove()}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {removeText}
            </button>
          </div>
        </fieldset>
      )}
    </>
  );
}
