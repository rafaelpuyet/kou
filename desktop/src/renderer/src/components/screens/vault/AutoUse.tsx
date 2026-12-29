import { type FormEvent, useState } from "react";
import type { VaultAutoRule, VaultCredentialSummary } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { formatMoney } from "../../../lib/format";
import { validDomain } from "./helpers";
import { PinInput } from "./PinInput";

const CURRENCIES = ["CLP", "EUR", "USD", "MXN", "COP", "ARS", "PEN", "UYU", "BRL", "GBP"];
const REGION_CURRENCY: Record<string, string> = { CL: "CLP", ES: "EUR", MX: "MXN", CO: "COP", AR: "ARS", PE: "PEN", UY: "UYU", BR: "BRL", GB: "GBP" };

/** As written by hand: 30.000 are thirty thousand pesos, and 30.50 thirty dollars and a half. */
function amountOf(text: string, currency: string): number | null {
  if (text === "") return null;
  const cents = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const [, whole = text, decimals = ""] = (cents > 0 && /^(.*)[.,](\d{1,2})$/.exec(text)) || [];
  return Number(`${whole.replace(/[.,]/g, "")}.${decimals || "0"}`);
}

/** Whether one saved account or card is used without asking and, for a card, up to how much and where. */
export function AutoUse({
  credential,
  busy,
  onSave,
}: {
  credential: VaultCredentialSummary;
  busy: boolean;
  /** Resolves to whether it was saved; null asks every time again. */
  onSave: (auto: VaultAutoRule | null, pin?: string) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const rule = credential.auto;
  const card = credential.type === "card";
  const [on, setOn] = useState(rule !== null);
  const [currency, setCurrency] = useState(rule?.currency || REGION_CURRENCY[navigator.language.split("-")[1] ?? ""] || "USD");
  const [each, setEach] = useState(rule?.perPurchase?.toString() ?? "");
  const [month, setMonth] = useState(rule?.perMonth?.toString() ?? "");
  const [anywhere, setAnywhere] = useState(rule !== null && rule.shops === null);
  const [shops, setShops] = useState(rule?.shops ?? []);
  const [shop, setShop] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [perPurchase, perMonth] = [amountOf(each, currency), amountOf(month, currency)];
  const typed = shop.trim();

  async function save(submitted: FormEvent) {
    submitted.preventDefault();
    if (!on) return void onSave(null);
    const allowed = typed ? [...new Set([...shops, typed])] : shops;
    let problem: string | null = null;
    if ([perPurchase, perMonth].some((value) => value !== null && !(value > 0))) problem = t("vault.amountInvalid");
    else if (typed && !validDomain(typed)) problem = t("vault.domainInvalid");
    else if (card && anywhere && perPurchase === null && perMonth === null) problem = t("vault.anywhereLimit");
    else if (card && !anywhere && allowed.length === 0) problem = t("vault.shopNeeded");
    else if (!/^\d{6}$/.test(pin)) problem = t("vault.pinFormat");
    setError(problem);
    if (problem !== null) return;
    setPin("");
    await onSave({ currency: card ? currency : "", perPurchase, perMonth, shops: anywhere ? null : allowed, spent: 0 }, pin);
  }

  function addShop() {
    if (!validDomain(typed)) return setError(t("vault.domainInvalid"));
    setError(null);
    setShops([...new Set([...shops, typed])]);
    setShop("");
  }

  const limit = (id: string, label: string, value: string, change: (value: string) => void) => (
    <div className="field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <input id={id} className="input" inputMode="decimal" autoComplete="off" placeholder={t("vault.noLimit")} value={value}
        disabled={busy} onChange={(event) => change(event.target.value.replace(/[^\d.,]/g, ""))} />
    </div>
  );

  return (
    <form className="vault-form vault-auto" onSubmit={(event) => void save(event)}>
      <div className="vault-actions" role="radiogroup" aria-label={t("vault.howUsed")}>
        {[false, true].map((value) => (
          // biome-ignore lint/a11y/useSemanticElements: same buttons as the rest of the screen
          <button key={String(value)} type="button" role="radio" aria-checked={on === value} disabled={busy}
            className={`btn btn-soft${on === value ? " is-active" : ""}`} onClick={() => { setOn(value); setError(null); }}>
            {t(value ? (card ? "vault.payAlone" : "vault.enterAlone") : "vault.askAlways")}
          </button>
        ))}
      </div>
      {on && card && (
        <>
          <div className="vault-pin-row">
            {limit(`auto-each-${credential.id}`, t("vault.perPurchase"), each, setEach)}
            {limit(`auto-month-${credential.id}`, t("vault.perMonth"), month, setMonth)}
            <div className="field">
              <label className="field-label" htmlFor={`auto-currency-${credential.id}`}>{t("vault.currency")}</label>
              <select id={`auto-currency-${credential.id}`} className="input" value={currency} disabled={busy} onChange={(event) => setCurrency(event.target.value)}>
                {[...new Set([currency, ...CURRENCIES])].map((code) => <option key={code}>{code}</option>)}
              </select>
            </div>
          </div>
          {rule && rule.spent > 0 && <p className="vault-warning">{t("vault.spent", { amount: formatMoney(rule.spent, rule.currency, locale) })}</p>}
          <div className="settings-switch-row">
            <span className="settings-switch-text"><span className="settings-switch-label" id={`auto-any-${credential.id}`}>{t("vault.anywhere")}</span></span>
            <button type="button" className="switch" role="switch" aria-checked={anywhere} aria-labelledby={`auto-any-${credential.id}`}
              disabled={busy} onClick={() => setAnywhere(!anywhere)} />
          </div>
          {!anywhere && (
            <>
              {shops.length > 0 && (
                <ul className="vault-list">
                  {shops.map((name) => (
                    <li key={name} className="vault-row">
                      <span className="settings-switch-text">{name}</span>
                      <button type="button" className="btn btn-ghost" disabled={busy} aria-label={t("vault.removeShop", { shop: name })}
                        onClick={() => setShops(shops.filter((item) => item !== name))}>{t("common.delete")}</button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="vault-shop">
                <input className="input" aria-label={t("vault.shop")} placeholder={t("vault.shopPlaceholder")} autoComplete="off" spellCheck={false}
                  value={shop} disabled={busy} onChange={(event) => setShop(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addShop(); } }} />
                <button type="button" className="btn btn-soft" disabled={busy || !typed} onClick={addShop}>{t("vault.addShop")}</button>
              </div>
            </>
          )}
        </>
      )}
      {on && <PinInput id={`auto-pin-${credential.id}`} label={t("settings.vaultPin")} value={pin} disabled={busy} onChange={setPin} />}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="settings-save">
        <button type="submit" className="btn btn-primary" disabled={busy || (!on && rule === null)}>{t("common.save")}</button>
      </div>
    </form>
  );
}
