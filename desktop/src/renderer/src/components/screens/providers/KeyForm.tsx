import { useState } from "react";
import { HOSTED_BASE_URLS } from "../../../../../shared/providers";
import { useI18n } from "../../../i18n";
import { getBridge } from "../../../lib/bridge";
import { apiFor } from "../../../session/manager";
import { normalizeHttpUrl } from "../helpers";
import { KeyInput } from "../KeyInput";

export const COMPATIBLE = "openai-compatible";

/** Plain http is only private inside this computer. */
function travelsOpen(address: string): boolean {
  const url = normalizeHttpUrl(address);
  return url !== null && url.startsWith("http:") && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
}

/** A provider that is set up with its key. */
export function KeyForm({ activeId, kind, onAdded }: { activeId: string; kind: string; onAdded: (provider: string) => Promise<void> }) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState(false);
  const custom = kind === COMPATIBLE;
  const hosted = HOSTED_BASE_URLS[kind];

  function edit(change: () => void) {
    change();
    setError(null);
    setUnread(false);
  }

  async function save() {
    if (busy) return;
    const baseUrl = hosted ?? normalizeHttpUrl(address);
    const invalid = !baseUrl
      ? t(address.trim() ? "onboarding.urlInvalid" : "onboarding.providerUrlRequired")
      : !custom && !key.trim() ? t("onboarding.providerKeyRequired") : null;
    setError(invalid);
    if (invalid || !baseUrl) return;
    setBusy(true);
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
      setError(t(taken ? "settings.accountLinked" : "settings.providerAddFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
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
              disabled={busy}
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
              disabled={busy}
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
        <KeyInput id="provider-api-key" value={key} disabled={busy} onChange={(value) => edit(() => setKey(value))} />
        {hosted && <span className="field-hint">{t("onboarding.providerKeyWhere", { host: new URL(hosted).host })}</span>}
      </div>
      {unread && <p className="field-hint" role="alert">{t("settings.providerListUnread")}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
        {busy && <span className="spinner" aria-hidden="true" />}
        {t(unread ? "settings.providerSaveAnyway" : "settings.add")}
      </button>
    </form>
  );
}
